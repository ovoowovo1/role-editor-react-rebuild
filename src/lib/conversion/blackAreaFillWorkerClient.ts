import type { PrecisionControlMode } from '../../workers/precisionWorkerProtocol';
import type { DecorationLayer } from '../../types/role';
import type { BlackFillV2Progress, BlackFillV2Result, FillRequest } from './black-fill-v2/types';
import { isBetterWhiteResult, startCoarseFill } from './blackAreaFillCoarseClient';
import { startPrecisionSession } from './blackAreaFillPrecisionClient';

export interface FillSession {
  cancel(): void;
  stopAndApply(): BlackFillV2Result | null;
  setMode?(mode: PrecisionControlMode): void;
  setCompactDropBudget?(maxDropRatio: number): void;
  setPaused?(paused: boolean): void;
}

export interface PrecisionSessionControl {
  initialMode?: PrecisionControlMode;
  resumeDecorations?: readonly DecorationLayer[];
}

export { isBetterWhiteResult };

export function startBlackFillV2(
  request: FillRequest,
  onProgress: (progress: BlackFillV2Progress) => void,
  onFailure: (message: string | null) => void,
  precisionControl?: PrecisionSessionControl
): FillSession {
  return request.options.precisionSearch
    ? startPrecisionSession(request, onProgress, onFailure, precisionControl)
    : startCoarseFill(request, onProgress, onFailure);
}
