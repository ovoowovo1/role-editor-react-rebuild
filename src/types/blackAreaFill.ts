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
  /** Currently active closed polygon where non-black pixels of placed decorations are concentrated. */
  dump: PinOutlineDraft;
  /** All non-black/non-white dump polygons (at least one entry; mirrors `dump` when omitted). */
  dumps?: PinOutlineDraft[];
  /** Index of the currently active dump polygon within `dumps`. */
  activeDumpIndex?: number;
  /** Which polygon is currently being edited on the stage. */
  activeZone: BlackAreaFillZone;
}

export function getDumpDrafts(draft: BlackAreaFillDraft): PinOutlineDraft[] {
  if (draft.dumps && draft.dumps.length > 0) {
    return draft.dumps;
  }
  return [draft.dump];
}

export function getActiveDumpIndex(draft: BlackAreaFillDraft): number {
  const list = getDumpDrafts(draft);
  const raw = draft.activeDumpIndex ?? 0;
  if (!Number.isInteger(raw) || raw < 0) return 0;
  return Math.min(raw, list.length - 1);
}

export function withDumpDrafts(
  draft: BlackAreaFillDraft,
  dumps: PinOutlineDraft[],
  activeDumpIndex = getActiveDumpIndex(draft)
): BlackAreaFillDraft {
  const safeDumps = dumps.length > 0 ? dumps : [EMPTY_PIN_OUTLINE_DRAFT];
  const safeIndex = Math.max(0, Math.min(activeDumpIndex, safeDumps.length - 1));
  return {
    ...draft,
    dump: safeDumps[safeIndex],
    dumps: safeDumps,
    activeDumpIndex: safeIndex
  };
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
  dumps: [EMPTY_PIN_OUTLINE_DRAFT],
  activeDumpIndex: 0,
  activeZone: 'target'
};

export const DEFAULT_BLACK_AREA_FILL_OPTIONS = {
  blackThreshold: 16,
  preferredLayerCount: 40,
  targetCoverage: 0.99
} satisfies BlackAreaFillOptions;
