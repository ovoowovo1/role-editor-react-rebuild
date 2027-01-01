import type { BlackAreaFillDraft } from '../../../types/blackAreaFill';
import type { DecorationLayer, PartOption } from '../../../types/role';
import type { DecodedAtlasRgba } from '../decorationRaster';
import type { EdgeBbox, Vec2 } from '../pinOutlineGeometry';

// White sprites expose only a thin colour rim; unlimited construction grows
// a finite working window instead of ever materialising an infinite draft.
export const WHITE_WORKING_BUDGET = 512;
export const WHITE_WORKING_BUDGET_STEP = 128;

export type Phase = 'analyze' | 'layout' | 'occlude' | 'verify' | 'optimize' | 'contour' | 'patch' | 'compact';
export interface BlackFillV2Options {
  precisionSearch?: boolean;
  /** Third white fill only. Reject strong cyan outside the user pocket. */
  concentrateCyan?: boolean;
  blackThreshold: number;
  targetCoverage: number;
  preferredLayerCount: number;
  /** Hard limit on the number of fill layers in any applicable result. */
  maxLayerCount?: number;
  /** Minimum allowed decoration scale (|scaleX| and |scaleY|). Defaults to editor minimum (0.001). */
  minDecoScale?: number;
  /** Maximum allowed core leak ratio in precision mode (e.g. 0.0002 = 0.02%). */
  maxLeakRatio?: number;
  /** Seconds without coverage gain before auto-switching to lossless compaction (0 = disabled). */
  stallCompactSeconds?: number;
  /** Minimum 8x covered cells gained per added layer during coverage mode (0 = disabled). */
  minLayerGainCells?: number;
  /** Maximum allowed coverage ratio drop from compact-entry peak (0 = strict lossless). */
  compactMaxDropRatio?: number;
  positionRange: number;
  /** Finite pass count for repeatable offline comparisons. Live search runs until stopped. */
  passes?: number;
  /** Optional quality tuning overrides for black fill. */
  gapPatchRounds?: number;
  gapPatchSamples?: number;
  gapPatchMaterials?: number;
  beamWidth?: number;
  beamCandidates?: number;
  refineResolution?: number;
}
export interface BlackFillV2Result {
  verification?: { scale: 8; covered: number; total: number; excludedBoundary?: number; fullCovered?: number };
  white?: boolean;
  decorations: DecorationLayer[];
  /** Verified size before lossless edits to this particular layout. */
  originalLayerCount: number;
  /** Size of a different, verified full-budget alternative, when outperformed. */
  referenceLayerCount?: number;
  coveredRatio: number;
  leakRatio: number;
  leakSamples: number;
  backgroundLoss: number;
  exposedSamples: number;
  /** Visible non-black samples after compositing, excluding the pocket. */
  visibleColorSamples?: number;
  lineCount?: number;
  lineLength?: number;
  spillSamples: number;
  largestLeakArea: number;
}
export interface PrecisionStats {
  thirdDevice?: 'retrying' | 'cpu' | 'webgpu';
  thirdGpu?: 'preparing' | 'running' | 'checking' | 'accepted' | 'fallback';
  whiteSearch?: {
    route: 'wave' | 'spiral' | 'concave';
    round: number;
    initialCoverage?: number;
    initialFailure?: string;
    rejection?: string;
    lastCoverage?: number;
    cyanRejected?: number;
    tintRejected?: number;
    repairSource?: 'private' | 'preview' | 'resume' | 'fresh';
    repairCoverage?: number;
    repairLeaks?: number;
    exchangeRound?: number;
    exchangeTrials?: number;
    exchangeGains?: number;
  };
  seed: number;
  branch: 'verify' | 'compact' | 'patch';
  attempts: number;
  outside: number;
  color: number;
  noGain: number;
  limit: number;
  empty: number;
  mode?: 'coverage' | 'compact';
  paused?: boolean;
  autoCompacted?: boolean;
}
export interface BlackFillV2Progress {
  precision?: PrecisionStats;
  phase: Phase;
  layouts: number;
  pass: number;
  elapsedMs: number;
  /** Never contains an unverified layer. */
  best: BlackFillV2Result | null;
  diagnostic?: { width: number; height: number; cells: Uint8Array };
}
export interface FillRequest {
  whiteCamp?: 'third' | 'royal';
  /** Research opt-in only. Normal editor requests keep the V5.5 path. */
  experimentalV56?: boolean;
  experimentalV57?: boolean;
  draft: BlackAreaFillDraft;
  parts: readonly PartOption[];
  underlay?: readonly DecorationLayer[];
  atlas: DecodedAtlasRgba;
  options: BlackFillV2Options;
  mode?: 'search' | 'repair';
  seedDecorations?: readonly DecorationLayer[];
  /** Optional worker-pool sharding so parallel workers explore disjoint layoutIndex sequences. */
  searchOffset?: number;
  searchStride?: number;
}
export interface Sprite {
  width: number;
  height: number;
  originX: number;
  originY: number;
  rgba: Uint8Array;
}
export interface Material extends Sprite {
  part: PartOption;
  hull: Vec2[];
  core: Vec2;
  pivot: Vec2;
  ratio: number;
  quality: number;
  blackArea: number;
  rimLength: number;
  colorArea: number;
  area: number;
  tip: number;
  tangent: number;
}
export interface Pose<T extends Sprite = Material> {
  m: T;
  x: number;
  y: number;
  sx: number;
  sy: number;
  deg: number;
  cos: number;
  sin: number;
}
export interface Grid {
  x: number;
  y: number;
  step: number;
  width: number;
  height: number;
  /** 0 outside, 1 reachable target, 2 dump, 3 unreachable boundary dead-zone. */
  zone: Uint8Array;
  total: number;
}
export interface Shape {
  polygon: readonly Vec2[];
  edges: EdgeBbox[];
  dump: readonly Vec2[];
  /** All closed dump polygons (union rasterized as zone 2). */
  dumps?: readonly (readonly Vec2[])[];
  /** Pole of inaccessibility for each dump polygon, sorted by descending radius. */
  foci?: readonly { focus: Vec2; radius: number }[];
  focus: Vec2;
  radius: number;
  outline: { point: Vec2; angle: number; bend: number }[];
  grid: Grid;
  distance: Float32Array;
  extent: number;
  range: number;
  contrast?: Float32Array;
  backdropRgba?: Float32Array;
}
export type Checkpoint = (phase: Phase, count?: number) => Promise<void> | undefined;
