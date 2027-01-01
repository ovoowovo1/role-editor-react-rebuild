import type { PrecisionControlMode, PrecisionOutput } from '../../workers/precisionWorkerProtocol';
import type { BlackFillV2Progress, BlackFillV2Result, FillRequest } from './black-fill-v2/types';
import { startCoarseFill } from './blackAreaFillCoarseClient';
import type { FillSession, PrecisionSessionControl } from './blackAreaFillSessionTypes';

export function startPrecisionSession(
  request: FillRequest,
  onProgress: (p: BlackFillV2Progress) => void,
  onFailure: (message: string | null) => void,
  control?: PrecisionSessionControl
): FillSession {
  const verifier = new Worker(new URL('../../workers/precisionFill.worker.ts', import.meta.url), { type: 'module' });
  let closed = false;
  let search: FillSession | undefined;
  let best: BlackFillV2Result | null = null;
  let submitted: BlackFillV2Result | null = null;
  let diagnostic: BlackFillV2Progress['diagnostic'];
  let precision: BlackFillV2Progress['precision'];
  let latest: BlackFillV2Progress = { phase: 'analyze', pass: 0, layouts: 0, elapsedMs: 0, best: null };
  let currentMode: PrecisionControlMode = control?.initialMode ?? 'coverage';
  let modeRevision = 0;
  let isPaused = false;
  const started = performance.now();

  function stopSearch() {
    search?.cancel();
    search = undefined;
  }

  function needsCoverageSearch() {
    if (request.whiteCamp && precision?.thirdGpu && precision.thirdGpu !== 'fallback') return false;
    return !best || (best.coveredRatio < request.options.targetCoverage && (!!request.whiteCamp || best.coveredRatio < 0.94 || best.spillSamples !== 0));
  }

  function startSearchIfNeeded() {
    if (closed || search || isPaused || currentMode === 'compact' || !needsCoverageSearch()) return;
    search = startCoarseFill(
      { ...request, options: { ...request.options, precisionSearch: false } },
      progress => {
        if (closed) return;
        latest = progress;
        if (progress.best && submitted !== progress.best) {
          submitted = progress.best;
          if (request.whiteCamp || !best || submitted.coveredRatio > best.coveredRatio + 0.002) {
            verifier.postMessage({ candidate: submitted });
          }
        }
        publish();
      },
      fail,
      () => best === null
    );
  }

  function cancel() {
    if (closed) return;
    closed = true;
    stopSearch();
    verifier.terminate();
  }

  function fail(message: string | null) {
    if (closed) return;
    cancel();
    onFailure(message);
  }

  function resumeSearch() {
    try {
      startSearchIfNeeded();
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  function publish() {
    if (closed) return;
    const isCompact =
      currentMode === 'compact' || precision?.mode === 'compact' || !!(!request.whiteCamp && best && best.coveredRatio >= request.options.targetCoverage);
    // The UI represents the requested pause state. An older stats packet
    // (or the immediate publish from the click itself) must not flip it back.
    const controlStats = precision ? { ...precision, paused: isPaused } : undefined;
    onProgress({
      ...latest,
      best,
      diagnostic,
      precision: controlStats,
      elapsedMs: Math.round(performance.now() - started),
      layouts: latest.layouts + (precision?.attempts ?? 0),
      phase: isCompact ? 'compact' : latest.phase
    });
  }

  verifier.onmessageerror = () => fail('Cannot decode precision worker response.');
  verifier.onerror = e => fail(e.message);
  verifier.onmessage = ({ data }: MessageEvent<PrecisionOutput>) => {
    if (closed) return;
    if ('error' in data) {
      fail(data.error);
      return;
    }
    // Worker output can already be queued when the user switches modes.
    // Keep the result and counters, but do not restore an older mode.
    const isCurrentMode = data.revision === modeRevision;
    precision = data.stats && !isCurrentMode ? { ...data.stats, mode: currentMode } : data.stats;
    if (request.whiteCamp && precision?.thirdGpu) {
      if (precision.thirdGpu === 'fallback') startSearchIfNeeded();
      else stopSearch();
    }
    if (isCurrentMode && precision?.mode === 'compact') {
      currentMode = 'compact';
      stopSearch();
    }
    if (data.best) {
      best = data.best;
      diagnostic = data.diagnostic;
      if (!request.whiteCamp && best.coveredRatio >= request.options.targetCoverage) {
        currentMode = 'compact';
        stopSearch();
      } else if (!needsCoverageSearch()) {
        stopSearch();
      }
    }
    publish();
  };

  try {
    verifier.postMessage({
      request,
      initialMode: control?.initialMode,
      resumeDecorations: control?.resumeDecorations
    });
    if (!control?.resumeDecorations?.length && currentMode === 'coverage') {
      startSearchIfNeeded();
    }
  } catch (e) {
    cancel();
    throw e;
  }

  return {
    cancel,
    stopAndApply() {
      if (closed || !best) return null;
      cancel();
      return best;
    },
    setMode(mode: PrecisionControlMode) {
      if (closed) return;
      currentMode = mode;
      verifier.postMessage({ control: 'setMode', mode, revision: ++modeRevision });
      if (mode === 'compact') {
        stopSearch();
      } else {
        resumeSearch();
      }
      publish();
    },
    setCompactDropBudget(maxDropRatio: number) {
      if (closed) return;
      verifier.postMessage({
        control: 'setCompactDropBudget',
        maxDropRatio: Number.isFinite(maxDropRatio) ? Math.max(0, maxDropRatio) : 0
      });
    },
    setPaused(paused: boolean) {
      if (closed) return;
      isPaused = paused;
      verifier.postMessage({ control: paused ? 'pause' : 'resume' });
      if (paused) {
        stopSearch();
      } else {
        resumeSearch();
      }
      publish();
    }
  };
}
