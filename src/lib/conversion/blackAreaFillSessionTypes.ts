import type { DecorationLayer } from '../../types/role';
import type { PrecisionControlMode } from '../../workers/precisionWorkerProtocol';
import type { BlackFillV2Result } from './black-fill-v2/types';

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
