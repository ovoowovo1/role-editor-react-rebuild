import { solveBlackFill } from '../lib/conversion/black-fill-v2/solver';
import { previewProof, type PreviewProof } from '../lib/conversion/black-fill-v2/previewProof';
import type { BlackFillV2Progress, BlackFillV2Result, FillRequest } from '../lib/conversion/black-fill-v2/types';

export type FillResponse =
  | { type: 'progress'; progress: BlackFillV2Progress; proof?: PreviewProof }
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
  let proof: PreviewProof | undefined;
  const experimental = data.experimentalV56 || data.experimentalV57;
  const deep = experimental && data.mode === 'repair';
  void solveBlackFill(data, {
    offset: data.searchOffset,
    stride: data.searchStride,
    onVerified: experimental
      ? v => {
          proof = previewProof(v);
        }
      : undefined,
    neighborhood: deep ? { guarded: data.experimentalV57 } : undefined,
    repairRounds: deep ? Infinity : undefined,
    onProgress(progress) {
      const best = progress.best === previous ? null : progress.best;
      previous = progress.best;
      const transfer = progress.diagnostic ? [progress.diagnostic.cells.buffer] : [];
      if (proof) transfer.push(proof.flags.buffer, proof.lines.buffer);
      scope.postMessage({ type: 'progress', progress: { ...progress, best }, proof }, transfer);
      proof = undefined;
    }
  })
    .then(result => scope.postMessage({ type: 'done', result }))
    .catch(error => scope.postMessage({ type: 'error', message: String(error) }));
};
