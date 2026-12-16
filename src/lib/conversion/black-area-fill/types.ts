import {
  ORIGINAL_DECO_MAX_SCALE,
  ORIGINAL_DECO_MIN_SCALE
} from '../../../constants/editor';
import type {
  BlackAreaFillOptions,
  BlackAreaFillPhase,
  BlackAreaFillPreviewFrame,
  BlackAreaFillStrategyId
} from '../../../types/blackAreaFill';
import type { DecorationLayer } from '../../../types/role';
import {
  SOLID_BLACK_ALPHA_THRESHOLD,
  type BlackFillMaterial
} from '../blackAreaFillMaterials';
import type { EdgeBbox, Vec2 } from '../pinOutlineGeometry';

export const MIN_SOLVER_SCALE = Math.max(ORIGINAL_DECO_MIN_SCALE, 0.002);
export const MAX_SOLVER_SCALE = ORIGINAL_DECO_MAX_SCALE;
export const MIN_ASPECT_RATIO = 0.2;
export const MAX_ASPECT_RATIO = 5.0;
export const INTERNAL_MAX_LAYERS = 2000;
export const PREVIEW_MAX_DIM = 240;
export const HEARTBEAT_INTERVAL_MS = 300;
export const SOLID_TRANSMITTANCE_THRESHOLD = (255 - SOLID_BLACK_ALPHA_THRESHOLD) / 255;
export const SAFE_SUB_TRANS_THRESHOLD = 10;

export const UNIFIED_CONFIG = {
  baseStep: 0.25,
  maxGridDim: 180,
  candidateSeeds: 9,
  refineTopK: 3,
  maxPoolSize: 12,
  angleOffsets: [0, Math.PI * 0.5, -Math.PI * 0.5, Math.PI] as readonly number[]
} as const;

export interface BlackAreaFillWarning {
  key: string;
  params?: Record<string, string | number>;
}

export interface BlackAreaFillProgress {
  strategy: BlackAreaFillStrategyId;
  phase: BlackAreaFillPhase;
  layerCount: number;
  phase1LayerCount: number | null;
  phase1Saturated: boolean;
  bestLayerCount: number;
  coveredRatio: number;
  visibleGaps: number;
  targetCoverage: number;
  outsideSpillPixels: number;
  nonBlackLeakPixels: number;
  elapsedMs: number;
  trials: number;
  lastImprovementMs: number;
  decorations?: DecorationLayer[];
  preview?: BlackAreaFillPreviewFrame;
}

export interface BlackAreaFillResult {
  strategy: BlackAreaFillStrategyId;
  /** Ordered top-to-bottom (`decorations[0]` is topmost layer). */
  decorations: DecorationLayer[];
  coveredRatio: number;
  visibleGaps: number;
  targetPixels: number;
  coveredPixels: number;
  outsideSpillPixels: number;
  nonBlackLeakPixels: number;
  phase1LayerCount: number;
  phase1Saturated: boolean;
  trials: number;
  elapsedMs: number;
  preview: BlackAreaFillPreviewFrame | null;
  cancelled: boolean;
  warnings: BlackAreaFillWarning[];
}

export interface GenerateBlackAreaFillRunOptions extends BlackAreaFillOptions {
  strategy?: BlackAreaFillStrategyId;
  signal?: AbortSignal;
  shouldStopAndApply?: () => boolean;
  shouldSkipToOptimize?: () => boolean;
  onProgress?: (progress: BlackAreaFillProgress) => void;
  /** Yield between layers/trials to keep UI/Worker responsive (default true). */
  asyncYield?: boolean;
  /** Cap Phase 2B search trials (default Infinity for unlimited-time UI runs). */
  maxOptimizeRounds?: number;
  /** Cap Phase 2B search duration in ms (default Infinity for unlimited-time UI runs). */
  maxOptimizeMs?: number;
}

export interface FillGrid {
  originX: number;
  originY: number;
  step: number;
  invStep: number;
  width: number;
  height: number;
  maskTarget: Uint8Array;
  maskUnion: Uint8Array;
  maskUnionDilated: Uint8Array;
  maskDump: Uint8Array;
  maskDumpSafe: Uint8Array;
  maskSafe: Uint8Array;
  subSafeTrans: Uint8Array;
  maskUncovered: Uint8Array;
  blackTransmittance: Float32Array;
  distToOutside: Float32Array;
  targetPixels: number;
  safePixels: number;
  targetPoly: readonly Vec2[];
  targetEdgeBboxes: readonly EdgeBbox[];
}

export interface PlacementPose {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotationRad: number;
}

export interface PlacedCandidate {
  material: BlackFillMaterial;
  pose: PlacementPose;
  newBlack: number;
}

export interface FrontierAnchor {
  x: number;
  y: number;
  nx: number;
  ny: number;
  clearance: number;
}

export interface WorldAabb {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface VerifiedStackAudit {
  legal: boolean;
  coveredPixels: number;
  outsideSpillPixels: number;
  nonBlackLeakPixels: number;
  composite: Uint8Array;
}
