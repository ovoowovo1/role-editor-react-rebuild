import type { BlackFillV2Progress, FillRequest } from './black-fill-v2/types';
import { isBetterWhiteResult, startCoarseFill } from './blackAreaFillCoarseClient';
import { startPrecisionSession } from './blackAreaFillPrecisionClient';
import type { FillSession, PrecisionSessionControl } from './blackAreaFillSessionTypes';

export type { FillSession, PrecisionSessionControl };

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
