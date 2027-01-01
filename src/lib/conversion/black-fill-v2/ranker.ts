import model from './rankWeights.json';
import type { Ranker } from './occlusionGraph';

// A residual ensemble of shallow trees, exported by packBlackRank.ts.
// Blend with the geometric score only after all tint has been paid.
export function makeRanker(weights: typeof model): Ranker {
  return x => {
    let pred = weights.intercept;
    for (const [i, cut, a, b] of weights.trees) pred += x[i] <= cut ? a : b;
    const geo = x[0] + 0.45 * x[3] * x[8];
    return 0.15 + (0.85 * Math.max(0, pred)) / Math.max(1e-8, geo);
  };
}
export const trainedRanker = makeRanker(model);
