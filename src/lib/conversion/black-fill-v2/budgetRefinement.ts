import { contained, place, toWorld } from './compositor';
import { poseKey } from './edgeBands';
import { posesMayOverlap, type Checked } from './precision';
import type { BlackFillV2Result, FillRequest, Pose, Shape } from './types';
import { MAX_LEAK, visibleCount } from './qualityValidator';
import { getBlackFillWasmSync } from './wasmKernel';

/** Continue a verified high-coverage full budget without changing fresh search. */
export function canRefineResumedBlackBudget(
  request: Pick<FillRequest, 'whiteCamp' | 'underlay' | 'options'>,
  hasResume: boolean,
  layerCount: number,
  coverage: number
): boolean {
  const cap = request.options.maxLayerCount;
  return (
    hasResume && !request.whiteCamp && !request.underlay?.length && cap !== undefined && cap <= 100 && layerCount === cap && coverage >= 0.9 && coverage < 0.97
  );
}

/** Anchor stretching helps moderately constrained Royal layouts. Keep the
 * scarce-budget and other-material searches unchanged. */
export function canUseAnchoredBudgetRefinement(
  request: Pick<FillRequest, 'whiteCamp' | 'underlay' | 'options' | 'draft'>,
  hasResume: boolean,
  stack: readonly Pose[],
  coverage: number
): boolean {
  const cap = request.options.maxLayerCount;
  const target = request.draft.target;
  // An anchored axis is most useful along a small set of long straight
  // silhouette edges; keep the original optimizer for dense/curved outlines.
  return (
    hasResume &&
    !request.whiteCamp &&
    !request.underlay?.length &&
    cap !== undefined &&
    cap >= 30 &&
    cap <= 64 &&
    stack.length === cap &&
    coverage < 0.9 &&
    target.pins.length <= 16 &&
    Object.keys(target.edgesByPinId).length === 0 &&
    stack.every(pose => pose.m.part.code.startsWith('royal_'))
  );
}

/** Reusing coverage-ranked edits is useful only when artifact cleanup is
 * already essentially complete: no leaks and at most one tenth of the
 * configured (capped) pixel tolerance in visible foreground defects. */
export function canReuseIndependentBudgetRefinement(result: BlackFillV2Result, maxLeakRatio: number): boolean {
  const total = result.verification?.total ?? 0;
  return total > 0 && result.leakSamples === 0 && visibleCount(result) <= Math.floor((total * Math.max(0, Math.min(maxLeakRatio, MAX_LEAK))) / 10);
}

function rankBudgetRefinements(stack: readonly Pose[], coarse: Shape, threshold: number, minScale: number, anchored = false) {
  const wasm = getBlackFillWasmSync();
  if (!wasm) return [];
  wasm.ensureShapeGeom(coarse);
  const gridId = wasm.optPrepareSweep(coarse, stack);
  const candidates: { index: number; pose: Pose; gain: number }[] = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    const original = stack[i];
    const center = toWorld(original, original.m.core);
    wasm.optSetLayer(gridId, i, threshold, 160, 1);
    const value = wasm.optEvalPose(gridId, original);
    const add = (pose: Pose, score?: number) => {
      if (Math.min(Math.abs(pose.sx), Math.abs(pose.sy)) < minScale || !contained(pose, coarse)) return;
      const gain = (score ?? wasm.optEvalPose(gridId, pose)) - value;
      if (gain > 0.005) candidates.push({ index: i, pose, gain });
    };
    const fitted = wasm.optSearchContourLayer(gridId, original);
    add(fitted.pose, fitted.score);
    const angle = (original.deg * Math.PI) / 180;
    for (const f of [1.025, 1.06, 1.12, 1.24, 1.48]) {
      for (const [x, y] of [
        [f, 1],
        [1, f],
        [f, f]
      ]) {
        add(place(original.m, center, original.sx * x, original.sy * y, angle));
      }
    }
    if (anchored && original.m.hull.length) {
      // Keep one support edge fixed while stretching toward a nearby gap.
      // A symmetric scale can spill on an already-flush opposite edge.
      const hull = original.m.hull;
      const core = original.m.core;
      const xs = hull.map(p => p.x - core.x),
        ys = hull.map(p => p.y - core.y);
      for (const f of [1.06, 1.15, 1.3]) {
        for (const x of [Math.min(...xs), Math.max(...xs)]) {
          const d = original.sx * (1 - f) * x;
          add(place(original.m, { x: center.x + d * original.cos, y: center.y + d * original.sin }, original.sx * f, original.sy, angle));
        }
        for (const y of [Math.min(...ys), Math.max(...ys)]) {
          const d = original.sy * (1 - f) * y;
          add(place(original.m, { x: center.x - d * original.sin, y: center.y + d * original.cos }, original.sx, original.sy * f, angle));
        }
      }
    }
    wasm.optCommitLayer(gridId, original);
  }
  return candidates.sort((a, b) => b.gain - a.gain);
}

/** At a crowded budget, use the existing compositing-aware WASM optimizer
 * to rank changes to a single stroke. Its low-resolution merit is only a
 * proposal: the normal 8× verifier must independently accept the result. */
export function createBudgetRefiner(coarse: Shape, threshold: number, minScale: number, reuseIndependent = false, anchored = false) {
  let ranked: Checked | undefined;
  let candidates: ReturnType<typeof rankBudgetRefinements> = [];
  let cursor = 0;
  let tried = new WeakMap<Pose, Set<string>>();
  let snapshots = 0;
  let reused = false;
  const refresh = (current: Checked) => {
    ranked = current;
    cursor = 0;
    reused = false;
    candidates = rankBudgetRefinements(current.stack, coarse, threshold, minScale, anchored);
  };
  return (current: Checked): Pose[] | null => {
    if (ranked !== current) {
      // A far-away change can also make an old proposal useful again.
      // Periodically forget recent attempts, while avoiding the same
      // failed high-ranked pose after each small unrelated improvement.
      if (++snapshots % 8 === 0) tried = new WeakMap();
      let independent: typeof candidates = [];
      if (reuseIndependent && ranked && !reused && ranked.stack.length === current.stack.length) {
        const previous = ranked.stack;
        const delta = previous.map((pose, i) => (pose !== current.stack[i] ? i : -1)).filter(i => i >= 0);
        if (delta.length === 1) {
          const changed = delta[0];
          const dirty = [previous[changed], current.stack[changed]];
          // Neither old nor new support of an independent proposal may
          // intersect the accepted edit. Only reuse a small ranked tail,
          // then refresh to discover new high-value nearby adjustments.
          independent = candidates
            .slice(cursor)
            .filter(({ index, pose }) => index !== changed && !dirty.some(p => posesMayOverlap(p, current.stack[index]) || posesMayOverlap(p, pose)))
            .slice(0, 4);
        }
      }
      if (independent.length) {
        ranked = current;
        cursor = 0;
        reused = true;
        candidates = independent;
      } else refresh(current);
    }
    for (;;) {
      while (cursor < candidates.length) {
        const { index, pose } = candidates[cursor++];
        const origin = current.stack[index];
        let keys = tried.get(origin);
        if (!keys) {
          keys = new Set();
          tried.set(origin, keys);
        }
        const key = poseKey(pose);
        if (keys.has(key)) continue;
        keys.add(key);
        const stack = current.stack.slice();
        stack[index] = pose;
        return stack;
      }
      if (!reused) return null;
      refresh(current);
    }
  };
}
