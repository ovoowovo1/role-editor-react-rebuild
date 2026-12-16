import type { FillResponse } from '../../workers/blackAreaFill.worker';
import type { BlackFillV2Progress, BlackFillV2Result, FillRequest } from './black-fill-v2/types';

export interface FillSession {
  cancel(): void;
  stopAndApply(): BlackFillV2Result | null;
}

export function startBlackFillV2(
  request: FillRequest,
  onProgress: (progress: BlackFillV2Progress) => void,
  onFailure: (message: string | null) => void
): FillSession {
  const worker = new Worker(new URL('../../workers/blackAreaFill.worker.ts', import.meta.url), { type: 'module' });
  let best: BlackFillV2Result | null = null;
  let diagnostic: BlackFillV2Progress['diagnostic'];
  let closed = false;
  function cancel() {
    closed = true;
    worker.terminate();
  }
  function fail(message: string | null) {
    if (closed) return;
    cancel();
    onFailure(message);
  }
  worker.onmessage = ({ data }: MessageEvent<FillResponse>) => {
    if (closed) return;
    if (data.type === 'error') return fail(data.message);
    if (data.type === 'done') {
      if (!data.result) return fail(null);
      best = data.result;
      worker.terminate();
      return;
    }
    best = data.progress.best ?? best;
    diagnostic = data.progress.diagnostic ?? diagnostic;
    onProgress({ ...data.progress, best, diagnostic });
  };
  worker.onerror = event => fail(event.message);
  try {
    const rgba = request.atlas.rgba.slice();
    worker.postMessage({ ...request, atlas: { ...request.atlas, rgba } }, [rgba.buffer]);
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
