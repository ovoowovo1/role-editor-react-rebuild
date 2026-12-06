import { normalizeCampCode } from '../../mock/options';
import type { PartOption } from '../../types/role';

export type PinOutlinePlayerCamp = 'skydow' | 'royal' | 'third';

export interface PinOutlineLocalVertex {
  readonly x: number;
  readonly y: number;
}

export interface PinOutlineMaterialSpec {
  camp: PinOutlinePlayerCamp;
  code: string;
  /** Local axis along which the dead-flat outer black edge runs ('x' horizontal or 'y' vertical). */
  edgeAxis: 'x' | 'y';
  /** Coordinate of the flat outer black edge on the perpendicular axis (Y if edgeAxis='x', X if edgeAxis='y'). */
  edgeCoord: number;
  /** +1 if interior body extends in +perp direction from edgeCoord; -1 if in -perp direction. */
  inwardSign: 1 | -1;
  /** Exact local start/end of the dead-flat solid-black outer edge (ordered so +N is inward). */
  flatA: PinOutlineLocalVertex;
  flatB: PinOutlineLocalVertex;
  /** Start/end of the dead-flat black segment along edgeAxis. */
  flatStart: number;
  flatEnd: number;
  flatLength: number;
  /** Full bounding span of the sprite along edgeAxis. */
  spanStart: number;
  spanEnd: number;
  totalSpan: number;
  /** Black border thickness perpendicular to the flat outer edge at scale = 1. */
  borderThickness: number;
  /** Exact sub-pixel local convex hull of solid opaque pixels (alpha >= 140) at scale = 1. */
  localHull: readonly PinOutlineLocalVertex[];
}

export const PIN_OUTLINE_CAMP_MATERIALS: Record<PinOutlinePlayerCamp, PinOutlineMaterialSpec> = {
  skydow: {
    camp: 'skydow',
    code: 'skydow_h_deco_15',
    edgeAxis: 'x',
    edgeCoord: -4.86,
    inwardSign: 1,
    flatA: { x: -9.1, y: -4.38 },
    flatB: { x: 6.15, y: -5.38 },
    flatStart: -9.1,
    flatEnd: 6.15,
    flatLength: 15.28,
    spanStart: -10.35,
    spanEnd: 8.45,
    totalSpan: 18.8,
    borderThickness: 2.5,
    localHull: [
      { x: -10.35, y: -4.15 },
      { x: 2.65, y: -5.15 },
      { x: 6.15, y: -5.15 },
      { x: 7.45, y: -4.15 },
      { x: 8.45, y: -3.15 },
      { x: 8.45, y: 2.35 },
      { x: 7.45, y: 3.35 },
      { x: 3.15, y: 5.35 },
      { x: 0.65, y: 5.35 },
      { x: -2.35, y: 4.35 },
      { x: -6.35, y: 1.35 },
      { x: -10.35, y: -3.65 }
    ]
  },
  royal: {
    camp: 'royal',
    code: 'royal_deco_11',
    edgeAxis: 'x',
    edgeCoord: -8.41,
    inwardSign: 1,
    flatA: { x: -15.15, y: -8.87 },
    flatB: { x: 12.1, y: -7.87 },
    flatStart: -15.15,
    flatEnd: 12.1,
    flatLength: 27.27,
    spanStart: -17.15,
    spanEnd: 14.35,
    totalSpan: 31.5,
    borderThickness: 3.0,
    localHull: [
      { x: -17.15, y: -8.55 },
      { x: -6.65, y: -8.55 },
      { x: 12.35, y: -7.55 },
      { x: 13.35, y: -6.55 },
      { x: 14.35, y: -3.55 },
      { x: 14.35, y: 1.95 },
      { x: 12.35, y: 5.95 },
      { x: 9.35, y: 7.95 },
      { x: 5.35, y: 8.95 },
      { x: 4.85, y: 8.95 },
      { x: 1.85, y: 6.95 },
      { x: -2.15, y: 3.95 },
      { x: -15.15, y: -6.05 },
      { x: -17.15, y: -8.05 }
    ]
  },
  third: {
    camp: 'third',
    code: 'third_deco_40',
    edgeAxis: 'x',
    edgeCoord: 4.15,
    inwardSign: -1,
    flatA: { x: 12.6, y: 4.15 },
    flatB: { x: -13.4, y: 4.15 },
    flatStart: -13.4,
    flatEnd: 12.6,
    flatLength: 26.0,
    spanStart: -14.65,
    spanEnd: 13.85,
    totalSpan: 28.5,
    borderThickness: 2.8,
    localHull: [
      { x: -14.65, y: 3.65 },
      { x: -12.65, y: 0.65 },
      { x: -9.65, y: -3.35 },
      { x: -8.65, y: -4.35 },
      { x: 7.85, y: -4.35 },
      { x: 12.85, y: 1.65 },
      { x: 13.85, y: 3.65 },
      { x: 13.85, y: 4.15 },
      { x: -14.65, y: 4.15 }
    ]
  }
};

export const PIN_OUTLINE_CURATED_LIST: readonly PinOutlineMaterialSpec[] = [
  PIN_OUTLINE_CAMP_MATERIALS.skydow,
  PIN_OUTLINE_CAMP_MATERIALS.royal,
  PIN_OUTLINE_CAMP_MATERIALS.third
];

export const DEFAULT_CIVIL_PIN_MATERIAL_CODE = PIN_OUTLINE_CAMP_MATERIALS.skydow.code;

export interface ResolvedPinOutlineMaterial {
  spec: PinOutlineMaterialSpec;
  option: PartOption;
  isCivil: boolean;
}

export function isPlayerCamp(camp: string | undefined): camp is PinOutlinePlayerCamp {
  return camp === 'skydow' || camp === 'royal' || camp === 'third';
}

export function resolvePinOutlineMaterial(
  campRaw: string,
  civilSelectedCode: string | null | undefined,
  decoOptions: readonly PartOption[]
): ResolvedPinOutlineMaterial | null {
  const normalized = normalizeCampCode(campRaw) ?? 'civil';
  const isCivil = !isPlayerCamp(normalized);

  const spec = isCivil
    ? PIN_OUTLINE_CURATED_LIST.find((item) => item.code === civilSelectedCode) ?? PIN_OUTLINE_CAMP_MATERIALS.skydow
    : PIN_OUTLINE_CAMP_MATERIALS[normalized];

  const option = decoOptions.find((item) => item.code === spec.code);
  if (!option) return null;

  return { spec, option, isCivil };
}
