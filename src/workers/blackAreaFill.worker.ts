import { solveBlackFill } from '../lib/conversion/black-fill-v2/solver';
import type { BlackFillV2Progress, BlackFillV2Result, FillRequest } from '../lib/conversion/black-fill-v2/types';

export type FillResponse =
  | { type: 'progress'; progress: BlackFillV2Progress }
  | { type: 'done'; result: BlackFillV2Result | null }
  | { type: 'error'; message: string };

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<FillRequest>) => void;
  postMessage(message: FillResponse, transfer?: Transferable[]): void;
};

// One disposable worker per search. The UI holds the last validated result,
// so applying or cancelling does not have to wait for an in-flight raster pass.
scope.onmessage = ({ data }) => {
  let previous: BlackFillV2Result | null = null;
  void solveBlackFill(data, {
    onProgress(progress) {
      const best = progress.best === previous ? null : progress.best;
      previous = progress.best;
      const transfer = progress.diagnostic ? [progress.diagnostic.cells.buffer] : [];
      scope.postMessage({ type: 'progress', progress: { ...progress, best } }, transfer);
    }
  }).then(result => scope.postMessage({ type: 'done', result }))
    .catch(error => scope.postMessage({ type: 'error', message: String(error) }));
};
