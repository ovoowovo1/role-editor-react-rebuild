import { EMPTY_PIN_OUTLINE_DRAFT, type PinOutlineDraft } from './pinOutline';
import type { DecorationLayer } from './role';

export type BlackAreaFillZone = 'target' | 'dump';

export type BlackAreaFillStrategyId =
  | 'edge-flush'
  | 'block-tiling'
  | 'outside-in'
  | 'wavefront-lns';

export const BLACK_AREA_FILL_STRATEGIES: readonly BlackAreaFillStrategyId[] = [
  'edge-flush',
  'block-tiling',
  'outside-in',
  'wavefront-lns'
];

export type BlackAreaFillPhase =
  | 'cover'
  | 'optimize-deterministic'
  | 'optimize-search';

/**
 * Compact per-pixel cell code for the live left-panel preview canvas:
 * 0 = outside blue target polygon
 * 1 = target area still uncovered
 * 2 = target area covered with solid black
 * 3 = inner orange non-black dump pocket
 * 4 = blue target outer border
 * 5 = orange dump border
 */
export type BlackAreaFillPreviewCell = 0 | 1 | 2 | 3 | 4 | 5;

export interface BlackAreaFillPreviewFrame {
  width: number;
  height: number;
  cells: Uint8Array;
}

export interface BlackAreaFillStagePreview {
  decorations: DecorationLayer[];
  hideGroupId: string | null;
}

export interface BlackAreaFillStrategySnapshot {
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
  decorations: DecorationLayer[];
  preview: BlackAreaFillPreviewFrame | null;
  done: boolean;
  error: string | null;
}

export interface BlackAreaFillDraft {
  /** Closed polygon defining the area that must end up pure black. */
  target: PinOutlineDraft;
  /** Closed polygon where non-black pixels of placed decorations are concentrated. */
  dump: PinOutlineDraft;
  /** Which polygon is currently being edited on the stage. */
  activeZone: BlackAreaFillZone;
}

export interface BlackAreaFillOptions {
  /** Max RGB channel value (0..255) counted as solid black (default 32). */
  blackThreshold: number;
  /** Target coverage fraction in [0.90, 1.0] to reach before Phase 2 reduction (default 0.99). */
  targetCoverage: number;
  /** Soft budget for visually complete fills; ignored when targeting exact 100%. */
  preferredLayerCount?: number;
  positionRange?: number;
}

export const EMPTY_BLACK_AREA_FILL_DRAFT: BlackAreaFillDraft = {
  target: EMPTY_PIN_OUTLINE_DRAFT,
  dump: EMPTY_PIN_OUTLINE_DRAFT,
  activeZone: 'target'
};

export const DEFAULT_BLACK_AREA_FILL_OPTIONS = {
  blackThreshold: 32,
  preferredLayerCount: 40,
  targetCoverage: 0.99
} satisfies BlackAreaFillOptions;
