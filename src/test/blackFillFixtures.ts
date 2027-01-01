import egg from '../lib/conversion/black-fill-v2/fixtures/egg.json';
import hat from '../lib/conversion/black-fill-v2/fixtures/hat.json';
import type { BlackAreaFillDraft } from '../types/blackAreaFill';
import type { PinOutlineDraft } from '../types/pinOutline';

export function outline(points: number[][], prefix = 'p'): PinOutlineDraft {
  return {
    pins: points.map(([x, y], i) => ({ id: prefix + i, x, y })),
    edgesByPinId: {},
    selectedPinId: null,
    selectedEdgePinId: null
  };
}

// Only geometry goes into the solver. The original decoration lists are never fixtures.
export function referenceDraft(key: 'hat' | 'egg'): BlackAreaFillDraft {
  const data = key === 'hat' ? hat : egg;
  return { target: outline(data.target, 't'), dump: outline(data.dump, 'd'), activeZone: 'target' };
}

function draft(target: number[][], x: number, y: number, radius: number): BlackAreaFillDraft {
  return {
    target: outline(target, 't'),
    dump: outline(
      [
        [x - radius, y - radius],
        [x + radius, y - radius],
        [x + radius, y + radius],
        [x - radius, y + radius]
      ],
      'd'
    ),
    activeZone: 'target'
  };
}

// Simplified scanline extents of the hand-laid black strokes at alpha >=128.
// The pockets approximate the final core positions, not saved editor pins.
export const fillCases = {
  hat: referenceDraft('hat'),
  egg: referenceDraft('egg'),
  hooked: draft(
    [
      [0, -27],
      [11, -27],
      [18, -23],
      [24, -11],
      [20, -11],
      [14, -19],
      [8, -21],
      [14, -13],
      [15, -7],
      [14, 3],
      [21, 11],
      [21, 21],
      [16, 25],
      [1, 31],
      [-5, 31],
      [-5, 21],
      [-9, 19],
      [-14, 3],
      [-13, -7],
      [-10, -15]
    ],
    12,
    9,
    1.2
  ),
  forked: draft(
    [
      [-34, -5],
      [-24, -5],
      [-16, -2],
      [-15, -9],
      [-10, -15],
      [-6, -17],
      [3, -17],
      [11, -13],
      [3, -5],
      [11, 5],
      [11, 13],
      [9, 17],
      [-3, 17],
      [-15, 13],
      [-24, 11]
    ],
    -7.3,
    -1,
    0.5
  ),
  ribbon: draft(
    [
      [-26, 6],
      [-18, -4],
      [-10, -10],
      [1, -13],
      [13, -10],
      [24, -2],
      [25, 5],
      [12, -3],
      [1, -6],
      [-9, -3],
      [-18, 4],
      [-23, 11]
    ],
    1,
    -9,
    1
  ),
  concave: draft(
    [
      [-16, -14],
      [-5, -14],
      [-5, 3],
      [4, 3],
      [4, -14],
      [17, -14],
      [17, 14],
      [-16, 14]
    ],
    0,
    8,
    2
  ),
  irregular: draft(
    [
      [-20, -8],
      [-5, -20],
      [8, -12],
      [17, -15],
      [20, 6],
      [8, 15],
      [-12, 9],
      [-21, 14]
    ],
    0,
    0,
    2
  ),
  tiny: draft(
    [
      [-10, -10],
      [10, -10],
      [10, 10],
      [-10, 10]
    ],
    1,
    2,
    0.15
  ),
  contrast: draft(
    [
      [-14, -12],
      [16, -12],
      [16, 14],
      [-14, 14]
    ],
    0,
    0,
    2
  )
};
