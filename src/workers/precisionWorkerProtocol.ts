import type { DecorationLayer } from '../types/role';
import type { BlackFillV2Result, FillRequest, PrecisionStats } from '../lib/conversion/black-fill-v2/types';

export type PrecisionControlMode = 'coverage' | 'compact';

export type PrecisionInput =
  | { request: FillRequest; initialMode?: PrecisionControlMode; resumeDecorations?: readonly DecorationLayer[] }
  | { candidate: BlackFillV2Result }
  | { control: 'setMode'; mode: PrecisionControlMode; revision: number }
  | { control: 'setCompactDropBudget'; maxDropRatio: number }
  | { control: 'pause' }
  | { control: 'resume' };

export type PrecisionProgress = {
  stats: PrecisionStats;
  best?: BlackFillV2Result;
  diagnostic?: { width: number; height: number; cells: Uint8Array };
};

export type PrecisionOutput =
  | { error: string }
  | (PrecisionProgress & { revision: number });

export const PRECISION_WORKER_CONFIG = {
  thirdMaterialCode: 'third_deco_45',
  royalMaterialCode: 'royal_deco_47',
  shaderPoseCapacity: 2048,
  thirdWaveCap: 1999,
  largeBlackRasterCells: 24_000_000,
  largeFanGridCells: 4_000_000,
  progressHeartbeatMs: 600,
  yieldIntervalMs: 16,
  idleWaitMs: 25
} as const;
