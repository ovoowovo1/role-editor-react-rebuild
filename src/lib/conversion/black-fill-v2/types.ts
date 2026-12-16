import type { DecorationLayer, PartOption } from '../../../types/role';
import type { BlackAreaFillDraft } from '../../../types/blackAreaFill';
import type { Vec2, EdgeBbox } from '../pinOutlineGeometry';
import type { DecodedAtlasRgba } from '../decorationRaster';

export type Phase = 'analyze' | 'layout' | 'occlude' | 'verify' | 'optimize';
export interface BlackFillV2Options {
  blackThreshold: number;
  targetCoverage: number;
  preferredLayerCount: number;
  positionRange: number;
  /** Finite pass count for repeatable offline comparisons. Live search runs until stopped. */
  passes?: number;
}
export interface BlackFillV2Result {
  decorations: DecorationLayer[];
  coveredRatio: number;
  leakRatio: number;
  leakSamples: number;
  backgroundLoss: number;
  exposedSamples: number;
  spillSamples: number;
  largestLeakArea: number;
}
export interface BlackFillV2Progress {
  phase: Phase;
  layouts: number;
  pass: number;
  elapsedMs: number;
  /** Never contains an unverified layer. */
  best: BlackFillV2Result | null;
  diagnostic?: { width: number; height: number; cells: Uint8Array };
}
export interface FillRequest {
  draft: BlackAreaFillDraft;
  parts: readonly PartOption[];
  underlay?: readonly DecorationLayer[];
  atlas: DecodedAtlasRgba;
  options: BlackFillV2Options;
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
  /** 0 outside, 1 target, 2 dump. */
  zone: Uint8Array;
  total: number;
}
export interface Shape {
  polygon: readonly Vec2[];
  edges: EdgeBbox[];
  dump: readonly Vec2[];
  focus: Vec2;
  radius: number;
  outline: { point: Vec2; angle: number; bend: number }[];
  grid: Grid;
  distance: Float32Array;
  extent: number;
  range: number;
  contrast?: Float32Array;
}
export type Checkpoint = (phase: Phase, count?: number) => Promise<void> | undefined;
