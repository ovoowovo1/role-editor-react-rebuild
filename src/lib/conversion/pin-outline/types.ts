import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import type { PinOutlinePrecision } from '../../../types/pinOutline';
import type { DecorationLayer } from '../../../types/role';
import type { Vec2 } from '../pinOutlineGeometry';

export const EDGE_CONTAINMENT_PAD = 0.08;
export const HULL_SAFETY_PAD = 0.06;
export const MIN_ADAPTIVE_SCALE = Math.max(ORIGINAL_DECO_MIN_SCALE, 0.04);
export const HEALTHY_SY_FLOOR_RATIO = 0.65;

export const PRECISION_SIMPLIFY_TOL: Record<PinOutlinePrecision, number> = {
  coarse: 0.75,
  balanced: 0.38,
  fine: 0.18
};

export interface PinOutlineGenerationOptions {
  targetThickness: number;
  precision: PinOutlinePrecision;
  maxLayers: number;
}

export interface PinOutlineWarning {
  key: string;
  params?: Record<string, string | number>;
}

export interface PinOutlineConversionResult {
  decorations: DecorationLayer[];
  materialCode: string;
  perimeter: number;
  coveredRatio: number;
  truncated: boolean;
  warnings: PinOutlineWarning[];
}

export interface BoundarySegment {
  a: Vec2;
  b: Vec2;
  isCurved: boolean;
  /** Dense sampled points along the actual boundary between a and b (for concave sagitta measurement). */
  densePoints: readonly Vec2[];
}

export interface PlacedSegmentDeco {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  /** Exact world-space endpoints of the placed material's dead-flat black outer edge. */
  flatA: Vec2;
  flatB: Vec2;
  /** Effective perpendicular black border thickness in local units. */
  blackThickness: number;
}
