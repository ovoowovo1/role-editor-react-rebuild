import { GlowFilter } from '@pixi/filter-glow';

interface DecoSelectionGlowFilterOptions {
  knockout?: boolean;
  color?: number;
  distance?: number;
}

/**
 * Matches TWRoleCgEditor DecoController selection glow (modules.js ~5495).
 * Old editor uses a shared filter with color 10092441 (0x99FF99, light green),
 * knockout, distance/outerStrength 4, quality 1.
 */
export function createDecoSelectionGlowFilter(options: DecoSelectionGlowFilterOptions = {}): GlowFilter {
  return new GlowFilter({
    distance: options.distance ?? 4,
    outerStrength: 4,
    innerStrength: 0,
    color: options.color ?? 0x99ff99,
    quality: 1,
    knockout: options.knockout ?? false,
    alpha: 1
  });
}

export function createDecoHoverGlowFilter(): GlowFilter {
  return new GlowFilter({
    distance: 3,
    outerStrength: 2.5,
    innerStrength: 0,
    color: 0x38bdf8,
    quality: 1,
    knockout: true,
    alpha: 0.9
  });
}
