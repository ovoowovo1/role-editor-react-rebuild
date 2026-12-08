import type {
  BlackAreaFillDraft,
  BlackAreaFillOptions,
  BlackAreaFillStrategyId
} from '../types/blackAreaFill';
import type { PartOption } from '../types/role';
import type { DecodedAtlasRgba } from '../lib/conversion/blackAreaFillMaterials';
import {
  generateBlackAreaFillDecos,
  type BlackAreaFillProgress,
  type BlackAreaFillResult
} from '../lib/conversion/blackAreaFillToDeco';

export interface BlackAreaFillWorkerStartMessage {
  type: 'start';
  id: string;
  draft: BlackAreaFillDraft;
  decoOptions: PartOption[];
  atlas: DecodedAtlasRgba;
  options: BlackAreaFillOptions & {
    strategy?: BlackAreaFillStrategyId;
    maxOptimizeRounds?: number;
    maxOptimizeMs?: number;
  };
}

export interface BlackAreaFillWorkerControlMessage {
  type: 'skipToOptimize' | 'stopAndApply' | 'cancel';
  id: string;
}

export type BlackAreaFillWorkerRequest =
  | BlackAreaFillWorkerStartMessage
  | BlackAreaFillWorkerControlMessage;

export type BlackAreaFillWorkerResponse =
  | { type: 'progress'; id: string; progress: BlackAreaFillProgress }
  | { type: 'done'; id: string; result: BlackAreaFillResult }
  | { type: 'error'; id: string; message: string };

interface ActiveRunControl {
  controller: AbortController;
  stopAndApply: boolean;
  skipToOptimize: boolean;
}

const scope = globalThis as unknown as {
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<BlackAreaFillWorkerRequest>) => void
  ): void;
  postMessage(message: BlackAreaFillWorkerResponse, transfer?: Transferable[]): void;
};

const activeRuns = new Map<string, ActiveRunControl>();

scope.addEventListener('message', (event) => {
  const message = event.data;
  if (!message?.id) return;

  if (message.type === 'cancel') {
    const run = activeRuns.get(message.id);
    if (run) {
      run.stopAndApply = false;
      run.controller.abort();
    }
    return;
  }

  if (message.type === 'stopAndApply') {
    const run = activeRuns.get(message.id);
    if (run) {
      run.stopAndApply = true;
    }
    return;
  }

  if (message.type === 'skipToOptimize') {
    const run = activeRuns.get(message.id);
    if (run) {
      run.skipToOptimize = true;
    }
    return;
  }

  if (message.type !== 'start') return;

  const control: ActiveRunControl = {
    controller: new AbortController(),
    stopAndApply: false,
    skipToOptimize: false
  };
  activeRuns.set(message.id, control);

  void generateBlackAreaFillDecos(message.draft, message.decoOptions, message.atlas, {
    ...message.options,
    signal: control.controller.signal,
    shouldStopAndApply: () => control.stopAndApply,
    shouldSkipToOptimize: () => control.skipToOptimize,
    asyncYield: true,
    onProgress: (progress) => {
      if (progress.preview) {
        const cellsCopy = new Uint8Array(progress.preview.cells);
        const payload: BlackAreaFillProgress = {
          ...progress,
          preview: {
            width: progress.preview.width,
            height: progress.preview.height,
            cells: cellsCopy
          }
        };
        scope.postMessage({ type: 'progress', id: message.id, progress: payload }, [cellsCopy.buffer]);
      } else {
        scope.postMessage({ type: 'progress', id: message.id, progress });
      }
    }
  })
    .then((result) => {
      if (result.preview) {
        const cellsCopy = new Uint8Array(result.preview.cells);
        const payload: BlackAreaFillResult = {
          ...result,
          preview: {
            width: result.preview.width,
            height: result.preview.height,
            cells: cellsCopy
          }
        };
        scope.postMessage({ type: 'done', id: message.id, result: payload }, [cellsCopy.buffer]);
      } else {
        scope.postMessage({ type: 'done', id: message.id, result });
      }
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      scope.postMessage({ type: 'error', id: message.id, message: msg });
    })
    .finally(() => {
      activeRuns.delete(message.id);
    });
});
