import { outline } from '../../../test/blackFillFixtures';
import type { FillRequest } from './types';

// Reconstructed D outline and disjoint upper, lower and left pockets.
export function pocketRequest(atlas: FillRequest['atlas'], parts: FillRequest['parts'], group = 'C'): FillRequest {
  const target = outline([
    [-12, -2.5],
    [-10, -8.7],
    [-5.8, -15.7],
    [1.7, -18.7],
    [8.2, -7.3],
    [12.5, -0.3],
    [2.5, 18.8],
    [-1.5, 17.1],
    [-6.9, 13.8],
    [-11.5, 7.9],
    [-11.9, 2]
  ]);
  const upper = outline(
    [
      [2, -14],
      [2, -3],
      [9, -3]
    ],
    'u'
  );
  const lower = outline(
    [
      [2, 14],
      [2, 3],
      [9, 3]
    ],
    'l'
  );
  const left = outline(
    [
      [-10, -5],
      [-10, 5],
      [-5, 0]
    ],
    's'
  );
  const dumps = group === 'A' ? [upper] : group === 'B' ? [lower] : group === 'C' ? [upper, lower] : [upper, lower, left];
  return {
    whiteCamp: 'third',
    parts,
    atlas,
    draft: { target, dump: dumps[0], dumps, activeZone: 'target' },
    options: {
      preferredLayerCount: 40,
      maxLayerCount: 500,
      blackThreshold: 16,
      positionRange: 60,
      targetCoverage: 0.99,
      concentrateCyan: true
    }
  };
}
