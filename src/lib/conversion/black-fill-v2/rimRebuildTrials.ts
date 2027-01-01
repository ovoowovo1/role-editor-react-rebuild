import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { findCurvedMaterials, findPolygonArcs } from './arcBands';
import { contained, place, toWorld } from './compositor';
import { findLongRims, findRims, polygonSides, poseKey } from './edgeBands';
import { boxesOverlap, poseBounds, type PoseBox as Box } from './poseBounds';
import type { RebuildContext } from './compactorStateMachine';
import type { Pose, Shape } from './types';

export function packDisjointBatches(candidates: readonly Pose[], maxBatch = 48): Pose[][] {
  const batches: Pose[][] = [];
  const batchBoxes: Box[][] = [];
  for (const p of candidates) {
    const b = poseBounds(p);
    let placed = false;
    for (let bi = 0; bi < batches.length; bi++) {
      if (batches[bi].length >= maxBatch) continue;
      const existing = batchBoxes[bi];
      let overlaps = false;
      for (let j = 0; j < existing.length; j++) {
        if (boxesOverlap(b, existing[j])) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        batches[bi].push(p);
        batchBoxes[bi].push(b);
        placed = true;
        break;
      }
    }
    if (!placed) {
      batches.push([p]);
      batchBoxes.push([b]);
    }
  }
  return batches.reverse();
}

export function buildFallbackChunks(stack: readonly Pose[], minScale: number): Pose[][] {
  const belowMin: Pose[] = [];
  const tier0: Pose[] = [];
  const tier1: Pose[] = [];
  const tier2: Pose[] = [];
  for (const p of stack) {
    const s = Math.min(Math.abs(p.sx), Math.abs(p.sy));
    if (s < minScale) belowMin.push(p);
    else if (s <= 0.002) tier0.push(p);
    else if (s <= 0.01) tier1.push(p);
    else tier2.push(p);
  }
  const chunks: Pose[][] = [];
  const pushTier = (list: Pose[], size: number) => {
    for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  };
  pushTier(tier2, 32);
  pushTier(tier1, 48);
  pushTier(tier0, 48);
  pushTier(belowMin, 48);
  return chunks;
}

function replaceIndices(stack: readonly Pose[], dropSet: ReadonlySet<number>, insertAt: number, replacement: readonly Pose[], insertAfter = false): Pose[] {
  const out: Pose[] = [];
  for (let i = 0; i < stack.length; i++) {
    if (!insertAfter && i === insertAt) out.push(...replacement);
    if (!dropSet.has(i)) out.push(stack[i]);
    if (insertAfter && i === insertAt) out.push(...replacement);
  }
  return out;
}

export function collectDupeGroups(stack: readonly Pose[]): { key: string; count: number }[] {
  const counts = new Map<string, number>();
  for (let i = 0; i < stack.length; i++) {
    const k = poseKey(stack[i]);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const list: { key: string; count: number }[] = [];
  for (const [key, count] of counts) {
    if (count >= 2) list.push({ key, count });
  }
  list.sort((a, b) => b.count - a.count);
  return list;
}

export interface RebuildEntry {
  key: string;
  trial: Pose[];
}

function findParallelStaircaseVictims(
  stack: readonly Pose[],
  edge: { a: { x: number; y: number }; angle: number; len: number },
  floorScale: number
): { idx: number; along: number }[] {
  const cos = Math.cos(edge.angle);
  const sin = Math.sin(edge.angle);
  const maxThick = Math.max(0.18, floorScale * 3.6);
  const victims: { idx: number; along: number }[] = [];
  for (let i = 0; i < stack.length; i++) {
    const p = stack[i];
    if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) > maxThick) continue;
    const alongSelfX = Math.abs(p.sx) * p.m.width >= Math.abs(p.sy) * p.m.height;
    const poseAngle = (p.deg * Math.PI) / 180 + (alongSelfX ? 0 : Math.PI / 2);
    if (Math.abs(Math.cos(poseAngle - edge.angle)) <= 0.9) continue;
    const c = toWorld(p, { x: p.m.originX + p.m.width / 2, y: p.m.originY + p.m.height / 2 });
    const along = (c.x - edge.a.x) * cos + (c.y - edge.a.y) * sin;
    const dist = (c.y - edge.a.y) * cos - (c.x - edge.a.x) * sin;
    if (along >= -0.15 && along <= edge.len + 0.15 && dist >= -0.05 && dist <= 1.05) {
      victims.push({ idx: i, along });
    }
  }
  return victims;
}

export function hasStaircaseSide(stack: readonly Pose[], shape: Shape | undefined, minScale: number): boolean {
  if (!shape) return false;
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const sides = polygonSides(shape, true);
  for (let si = 0; si < sides.length; si++) {
    if (findParallelStaircaseVictims(stack, sides[si], floorScale).length >= 4) return true;
  }
  return false;
}

/**
 * Build whole-side staircase collapse trials (Part 0: replacing parallel 3..20 layer rim staircases
 * with 1-tier or self-masking 2-tier elongated strips, plus middle-only collapse preserving corners),
 * fine rim strip replacements (Part A), and collinear small-square chain replacements (Part B).
 */
export function buildRebuildTrials(
  stack: readonly Pose[],
  shape: Shape,
  minScale: number,
  rebuildCtx: RebuildContext,
  soleSolidOf: (p: Pose) => number,
  soleMaskOf: (p: Pose) => number,
  triedKeys: ReadonlySet<string>
): RebuildEntry[] {
  const compactRims = findRims(rebuildCtx.pool, rebuildCtx.white, rebuildCtx.threshold);
  const longRims = findLongRims(rebuildCtx.pool, rebuildCtx.white, rebuildCtx.threshold);
  const rims = compactRims;
  if (!rims.length && !longRims.length) return [];
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const sides = polygonSides(shape, true);
  const context = {
    stack,
    shape,
    rebuildCtx,
    soleSolidOf,
    soleMaskOf,
    triedKeys,
    rims,
    longRims,
    floorScale,
    sides
  };
  const trials: RebuildEntry[] = [];
  // Earlier strategies own the budget. Consumers pop trials in insertion order.
  for (const strategy of [staircaseTrials, clusterTrials, longStripTrials, chainTrials, arcTrials]) {
    const remaining = 128 - trials.length;
    if (!remaining) break;
    trials.push(...strategy(context, remaining));
  }
  return trials.reverse();
}

interface TrialContext {
  stack: readonly Pose[];
  shape: Shape;
  rebuildCtx: RebuildContext;
  soleSolidOf: (p: Pose) => number;
  soleMaskOf: (p: Pose) => number;
  triedKeys: ReadonlySet<string>;
  rims: ReturnType<typeof findRims>;
  longRims: ReturnType<typeof findLongRims>;
  floorScale: number;
  sides: ReturnType<typeof polygonSides>;
}

function trialCollector({ stack, triedKeys }: TrialContext, maxTrials: number) {
  const trials: RebuildEntry[] = [];

  const pushTrial = (key: string, trial: Pose[]) => {
    if (triedKeys.has(key) || trial.length >= stack.length || trials.length >= maxTrials) return;
    trials.push({ key, trial });
  };
  return { trials, pushTrial };
}

function staircaseTrials(ctx: TrialContext, maxTrials: number): RebuildEntry[] {
  const { stack, shape, rims, longRims, floorScale, sides } = ctx;
  const { trials, pushTrial } = trialCollector(ctx, maxTrials);
  // Part 0: Whole-side staircase collapse across top 2 rim materials.
  const makeTier = (
    candRim: (typeof rims)[number],
    edge: { a: { x: number; y: number }; angle: number; len: number },
    thin: number,
    segStart = 0,
    segEnd = edge.len
  ): Pose[] => {
    const segLen = segEnd - segStart;
    if (segLen <= 0.05) return [];
    const cos = Math.cos(edge.angle);
    const sin = Math.sin(edge.angle);
    const rAlongX = Math.abs(Math.cos(candRim.angle)) > Math.abs(Math.sin(candRim.angle));
    const wide = Math.min(thin * 4.9, Math.max(thin, (segLen * 0.96) / Math.max(1, candRim.length)));
    const sx = rAlongX ? wide : thin;
    const sy = rAlongX ? thin : wide;
    const localAngle = Math.atan2(sy * Math.sin(candRim.angle), sx * Math.cos(candRim.angle));
    const span = candRim.length * Math.hypot(sx * Math.cos(candRim.angle), sy * Math.sin(candRim.angle));
    const count = Math.max(1, Math.ceil(segLen / (span * 0.9)));
    const out: Pose[] = [];
    for (let j = 0; j < count; j++) {
      const rawAlong = segStart + ((j + 0.5) / count) * segLen;
      const along = Math.min(Math.max(span * 0.505, rawAlong), edge.len - span * 0.505);
      const pos = { x: edge.a.x + cos * along - sin * 0.0008, y: edge.a.y + sin * along + cos * 0.0008 };
      const p = place(candRim.m, pos, sx, sy, edge.angle - localAngle, candRim.pivot);
      if (contained(p, shape)) out.push(p);
    }
    return out;
  };

  // Part 0: Whole-side staircase collapse across top compact & long rim materials.
  const sideRims: typeof rims = [];
  if (longRims.length) sideRims.push(longRims[0]);
  for (let ri = 0; ri < Math.min(2, rims.length); ri++) {
    if (!sideRims.some(r => r.m === rims[ri].m)) sideRims.push(rims[ri]);
  }
  for (let ri = 0; ri < sideRims.length && trials.length < maxTrials; ri++) {
    const candRim = sideRims[ri];
    for (let si = 0; si < sides.length && trials.length < maxTrials; si++) {
      const edge = sides[si];
      if (edge.len < 9 && candRim !== rims[0] && candRim.length > 48) continue;
      const victims = findParallelStaircaseVictims(stack, edge, floorScale);
      if (victims.length < 3) continue;
      const dropAll = new Set<number>(victims.map(v => v.idx));
      const insertAllAt = Math.min(...dropAll);
      const medThin = Math.max(floorScale * 1.55, 0.078);
      const tightThin = Math.max(floorScale * 1.3, 0.065);
      const innerThin = Math.max(floorScale * 2.35, 0.118);

      const schemes: { name: string; strips: Pose[]; drop: Set<number>; insertAt: number }[] = [
        { name: `s${si}:r${ri}:1med`, strips: makeTier(candRim, edge, medThin), drop: dropAll, insertAt: insertAllAt },
        {
          name: `s${si}:r${ri}:1tight`,
          strips: makeTier(candRim, edge, tightThin),
          drop: dropAll,
          insertAt: insertAllAt
        },
        {
          name: `s${si}:r${ri}:2tier`,
          strips: [...makeTier(candRim, edge, floorScale), ...makeTier(candRim, edge, innerThin)],
          drop: dropAll,
          insertAt: insertAllAt
        }
      ];

      // Middle-only collapse (keep the 2 victims closest to the two vertices/corners).
      if (victims.length >= 5) {
        const sortedByAlong = victims.slice().sort((a, b) => a.along - b.along);
        const midVictims = sortedByAlong.slice(1, sortedByAlong.length - 1);
        const midStart = Math.max(0, midVictims[0].along - 0.35);
        const midEnd = Math.min(edge.len, midVictims[midVictims.length - 1].along + 0.35);
        const dropMid = new Set<number>(midVictims.map(v => v.idx));
        const insertMidAt = Math.min(...dropMid);
        schemes.push({
          name: `s${si}:r${ri}:mid1`,
          strips: makeTier(candRim, edge, medThin, midStart, midEnd),
          drop: dropMid,
          insertAt: insertMidAt
        });
        schemes.push({
          name: `s${si}:r${ri}:mid2`,
          strips: [...makeTier(candRim, edge, floorScale, midStart, midEnd), ...makeTier(candRim, edge, innerThin, midStart, midEnd)],
          drop: dropMid,
          insertAt: insertMidAt
        });
      }

      for (const sc of schemes) {
        if (!sc.strips.length || sc.strips.length >= sc.drop.size) continue;
        pushTrial(sc.name, replaceIndices(stack, sc.drop, sc.insertAt, sc.strips));
      }
    }
  }
  return trials;
}

function clusterTrials(ctx: TrialContext, maxTrials: number): RebuildEntry[] {
  const { stack, shape, soleSolidOf, rims, floorScale, sides } = ctx;
  const { trials, pushTrial } = trialCollector(ctx, maxTrials);
  // Part C: Material-agnostic & angle-agnostic spatial confetti-cluster replacement.
  // Finds dense 3x3 piles (>=4 tiny layers <= 0.09) regardless of material/rotation
  // and proposes 1-2 clean elongated high-purity strips aligned to the nearest edge.
  if (trials.length < maxTrials && rims.length > 0) {
    const smallCapC = Math.max(0.09, floorScale * 1.8);
    const smallItems: { idx: number; cx: number; cy: number }[] = [];
    for (let i = 0; i < stack.length; i++) {
      const p = stack[i];
      if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) <= smallCapC) {
        const c = toWorld(p, { x: p.m.originX + p.m.width / 2, y: p.m.originY + p.m.height / 2 });
        smallItems.push({ idx: i, cx: c.x, cy: c.y });
      }
    }
    const buckets = new Map<string, { idx: number; cx: number; cy: number }[]>();
    for (let si = 0; si < smallItems.length; si++) {
      const item = smallItems[si];
      const k0 = `a:${Math.floor(item.cx / 3)},${Math.floor(item.cy / 3)}`;
      const k1 = `b:${Math.floor((item.cx + 1.5) / 3)},${Math.floor((item.cy + 1.5) / 3)}`;
      let b0 = buckets.get(k0);
      if (!b0) {
        b0 = [];
        buckets.set(k0, b0);
      }
      b0.push(item);
      let b1 = buckets.get(k1);
      if (!b1) {
        b1 = [];
        buckets.set(k1, b1);
      }
      b1.push(item);
    }
    const seenClusterSig = new Set<string>();
    const clusters = [...buckets.entries()].filter(([, list]) => list.length >= 4).sort((a, b) => b[1].length - a[1].length);

    const scalePairs: [number, number][] = [
      [0.24, 0.12],
      [0.2, 0.1],
      [0.16, 0.08],
      [0.12, 0.06]
    ];
    let processedClusters = 0;
    for (const [bKey, cluster] of clusters) {
      if (processedClusters >= 10 || trials.length >= maxTrials) break;
      const sig = cluster
        .map(x => x.idx)
        .sort((a, b) => a - b)
        .join(',');
      if (seenClusterSig.has(sig)) continue;
      seenClusterSig.add(sig);
      processedClusters++;

      const cx = cluster.reduce((sum, x) => sum + x.cx, 0) / cluster.length;
      const cy = cluster.reduce((sum, x) => sum + x.cy, 0) / cluster.length;
      let bestEdge = sides[0];
      let minDist = Infinity;
      for (let ei = 0; ei < sides.length; ei++) {
        const e = sides[ei];
        const ec = Math.cos(e.angle),
          es = Math.sin(e.angle);
        const al = Math.max(0, Math.min(e.len, (cx - e.a.x) * ec + (cy - e.a.y) * es));
        const d = Math.hypot(cx - (e.a.x + ec * al), cy - (e.a.y + es * al));
        if (d < minDist) {
          minDist = d;
          bestEdge = e;
        }
      }
      const dropAll = new Set<number>(cluster.map(x => x.idx));
      const insertLo = Math.min(...dropAll);
      const insertHi = Math.max(...dropAll);

      for (let ri = 0; ri < Math.min(2, rims.length) && trials.length < maxTrials; ri++) {
        const candRim = rims[ri];
        const rAlongX = Math.abs(Math.cos(candRim.angle)) > Math.abs(Math.sin(candRim.angle));
        const pivot = { x: candRim.m.originX + candRim.m.width / 2, y: candRim.m.originY + candRim.m.height / 2 };
        let repl: Pose[] | null = null;
        for (const [lenS, thinS] of scalePairs) {
          const sx = rAlongX ? Math.max(floorScale, lenS) : Math.max(floorScale, thinS);
          const sy = rAlongX ? Math.max(floorScale, thinS) : Math.max(floorScale, lenS);
          for (const flip of [0, Math.PI]) {
            const p = place(candRim.m, { x: cx, y: cy }, sx, sy, bestEdge.angle + flip, pivot);
            if (contained(p, shape)) {
              repl = [p];
              break;
            }
          }
          if (repl) break;
        }
        if (!repl) {
          // Fallback: align along bestEdge near centroid using outer lip
          const ec = Math.cos(bestEdge.angle),
            es = Math.sin(bestEdge.angle);
          const midAl = Math.max(0.5, Math.min(bestEdge.len - 0.5, (cx - bestEdge.a.x) * ec + (cy - bestEdge.a.y) * es));
          const sx = rAlongX ? Math.max(floorScale, 0.24) : Math.max(floorScale, 0.06);
          const sy = rAlongX ? Math.max(floorScale, 0.06) : Math.max(floorScale, 0.24);
          const la = Math.atan2(sy * Math.sin(candRim.angle), sx * Math.cos(candRim.angle));
          const pos = { x: bestEdge.a.x + ec * midAl - es * 0.001, y: bestEdge.a.y + es * midAl + ec * 0.001 };
          const p = place(candRim.m, pos, sx, sy, bestEdge.angle - la, candRim.pivot);
          if (contained(p, shape)) repl = [p];
        }
        if (!repl || repl.length >= cluster.length) continue;

        // Variant 1a: replace all at bottom of cluster z-range
        pushTrial(`pC:${bKey}:r${ri}:lo`, replaceIndices(stack, dropAll, insertLo, repl));

        // Variant 1b: replace all at top of cluster z-range (hides lower colored bellies)
        if (insertHi !== insertLo) {
          pushTrial(`pC:${bKey}:r${ri}:hi`, replaceIndices(stack, dropAll, insertHi, repl, true));
        }

        // Variant 2: conservative 75% lowest-soleSolid subset replacement
        if (cluster.length >= 6) {
          const sorted = cluster.slice().sort((a, b) => soleSolidOf(stack[a.idx]) - soleSolidOf(stack[b.idx]));
          const dropSub = new Set<number>(sorted.slice(0, Math.floor(cluster.length * 0.75)).map(x => x.idx));
          if (dropSub.size > repl.length) {
            pushTrial(`pC:${bKey}:r${ri}:sub`, replaceIndices(stack, dropSub, Math.min(...dropSub), repl));
          }
        }
      }
    }
  }
  return trials;
}

function longStripTrials(ctx: TrialContext, maxTrials: number): RebuildEntry[] {
  const { stack, shape, soleSolidOf, soleMaskOf, rims, floorScale, sides } = ctx;
  const { trials, pushTrial } = trialCollector(ctx, maxTrials);
  // Part A: safe per-side long-strip replacement across top 3 rim materials at two thicknesses.
  const thinCandidates = [floorScale, Math.min(0.1, floorScale * 1.6)];
  for (let ri = 0; ri < Math.min(3, rims.length) && trials.length < maxTrials; ri++) {
    const candRim = rims[ri];
    const rAlongX = Math.abs(Math.cos(candRim.angle)) > Math.abs(Math.sin(candRim.angle));
    for (let ti = 0; ti < thinCandidates.length && trials.length < maxTrials; ti++) {
      const thin = thinCandidates[ti];
      const stripDepth = thin * Math.max(2, candRim.depth) * 0.95;
      for (let si = 0; si < sides.length && trials.length < maxTrials; si++) {
        const edge = sides[si];
        const cos = Math.cos(edge.angle);
        const sin = Math.sin(edge.angle);
        const wide = Math.min(thin * 4.9, Math.max(thin, (edge.len * 0.92) / Math.max(1, candRim.length)));
        const sx = rAlongX ? wide : thin;
        const sy = rAlongX ? thin : wide;
        const localAngle = Math.atan2(sy * Math.sin(candRim.angle), sx * Math.cos(candRim.angle));
        const span = candRim.length * Math.hypot(sx * Math.cos(candRim.angle), sy * Math.sin(candRim.angle));
        const count = Math.max(1, Math.ceil(edge.len / (span * 0.88)));
        const newStrips: Pose[] = [];
        for (let j = 0; j < count; j++) {
          const along = Math.min(Math.max(span * 0.505, ((j + 0.5) * edge.len) / count), edge.len - span * 0.505);
          const pos = { x: edge.a.x + cos * along - sin * 0.0008, y: edge.a.y + sin * along + cos * 0.0008 };
          const p = place(candRim.m, pos, sx, sy, edge.angle - localAngle, candRim.pivot);
          if (contained(p, shape)) newStrips.push(p);
        }
        if (!newStrips.length) continue;

        const victims: number[] = [];
        for (let i = 0; i < stack.length; i++) {
          const p = stack[i];
          if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) > thin * 1.4) continue;
          if (soleMaskOf(p) > 24) continue;
          const c = toWorld(p, { x: p.m.originX + p.m.width / 2, y: p.m.originY + p.m.height / 2 });
          const along = (c.x - edge.a.x) * cos + (c.y - edge.a.y) * sin;
          const dist = (c.y - edge.a.y) * cos - (c.x - edge.a.x) * sin;
          const halfThick = Math.min(Math.abs(p.sx) * p.m.width, Math.abs(p.sy) * p.m.height) * 0.5;
          if (along >= -0.05 && along <= edge.len + 0.05 && dist >= -0.05 && dist + halfThick * 0.5 <= stripDepth * 1.15) {
            victims.push(i);
          }
        }
        if (victims.length >= newStrips.length + 1) {
          if (victims.length >= newStrips.length + 2) {
            const sorted = victims.slice().sort((a, b) => soleSolidOf(stack[a]) + soleMaskOf(stack[a]) - (soleSolidOf(stack[b]) + soleMaskOf(stack[b])));
            const dropCount = Math.min(sorted.length, newStrips.length + Math.max(1, Math.floor((sorted.length - newStrips.length) * 0.7)));
            const dropSet = new Set(sorted.slice(0, dropCount));
            pushTrial(`pA:s${si}:r${ri}:t${ti}:sub`, replaceIndices(stack, dropSet, Math.min(...dropSet), newStrips));
          }
          pushTrial(`pA:s${si}:r${ri}:t${ti}:all`, replaceIndices(stack, new Set(victims), victims[0], newStrips));
        }
      }
    }
  }
  return trials;
}

function chainTrials(ctx: TrialContext, maxTrials: number): RebuildEntry[] {
  const { stack, shape, soleMaskOf, floorScale } = ctx;
  const { trials, pushTrial } = trialCollector(ctx, maxTrials);
  // Part B: collinear small-square chain -> 1 elongated strip replacement
  const smallCap = floorScale * 1.6;
  const smallIndices: number[] = [];
  for (let i = 0; i < stack.length; i++) {
    const p = stack[i];
    if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) <= smallCap && soleMaskOf(p) <= 16) {
      smallIndices.push(i);
    }
  }
  const usedInChain = new Set<number>();
  for (let si = 0; si < smallIndices.length; si++) {
    const seedIdx = smallIndices[si];
    if (usedInChain.has(seedIdx)) continue;
    const seed = stack[seedIdx];
    const alongSeedX = Math.abs(seed.sx) * seed.m.width >= Math.abs(seed.sy) * seed.m.height;
    const tx = alongSeedX ? seed.cos : -seed.sin;
    const ty = alongSeedX ? seed.sin : seed.cos;
    const nx = -ty;
    const ny = tx;
    const seedCenter = toWorld(seed, { x: seed.m.originX + seed.m.width / 2, y: seed.m.originY + seed.m.height / 2 });
    const seedT = seedCenter.x * tx + seedCenter.y * ty;
    const seedN = seedCenter.x * nx + seedCenter.y * ny;
    const seedHalf = (alongSeedX ? seed.m.width * Math.abs(seed.sx) : seed.m.height * Math.abs(seed.sy)) * 0.5;

    const chain: { idx: number; tLo: number; tHi: number; nMid: number; thick: number }[] = [
      {
        idx: seedIdx,
        tLo: seedT - seedHalf,
        tHi: seedT + seedHalf,
        nMid: seedN,
        thick: Math.min(Math.abs(seed.sx), Math.abs(seed.sy))
      }
    ];

    for (let sj = si + 1; sj < smallIndices.length && chain.length < 8; sj++) {
      const qIdx = smallIndices[sj];
      if (usedInChain.has(qIdx)) continue;
      const q = stack[qIdx];
      if (q.m !== seed.m) continue;
      if (Math.abs(Math.cos(((q.deg - seed.deg) * Math.PI) / 180)) <= 0.94) continue;
      const c = toWorld(q, { x: q.m.originX + q.m.width / 2, y: q.m.originY + q.m.height / 2 });
      const qN = c.x * nx + c.y * ny;
      if (Math.abs(qN - seedN) > 0.25) continue;
      const qT = c.x * tx + c.y * ty;
      const qHalf = (alongSeedX ? q.m.width * Math.abs(q.sx) : q.m.height * Math.abs(q.sy)) * 0.5;
      chain.push({
        idx: qIdx,
        tLo: qT - qHalf,
        tHi: qT + qHalf,
        nMid: qN,
        thick: Math.min(Math.abs(q.sx), Math.abs(q.sy))
      });
    }

    if (chain.length < 2) continue;
    chain.sort((a, b) => a.tLo - b.tLo);
    const minT = chain[0].tLo;
    const maxT = chain[chain.length - 1].tHi;
    const avgN = chain.reduce((acc, s) => acc + s.nMid, 0) / chain.length;
    const maxThick = Math.max(floorScale, ...chain.map(s => s.thick));
    const spanDim = alongSeedX ? seed.m.width : seed.m.height;
    const neededLen = (maxT - minT) / Math.max(1, spanDim);
    const clampedLen = Math.min(4.9 * maxThick, Math.max(floorScale, neededLen));
    if (clampedLen < neededLen * 0.85) continue;

    const midT = (minT + maxT) * 0.5;
    const worldCenter = { x: midT * tx + avgN * nx, y: midT * ty + avgN * ny };
    const csx = alongSeedX ? clampedLen * Math.sign(seed.sx || 1) : maxThick * Math.sign(seed.sx || 1);
    const csy = alongSeedX ? maxThick * Math.sign(seed.sy || 1) : clampedLen * Math.sign(seed.sy || 1);
    const pivot = { x: seed.m.originX + seed.m.width / 2, y: seed.m.originY + seed.m.height / 2 };
    const host = place(seed.m, worldCenter, csx, csy, (seed.deg * Math.PI) / 180, pivot);
    if (!contained(host, shape)) continue;

    const dropSet = new Set(chain.map(s => s.idx));
    for (const idx of dropSet) usedInChain.add(idx);
    pushTrial(`pB:${seedIdx}:${chain.length}`, replaceIndices(stack, dropSet, Math.min(...dropSet), [host]));
  }
  return trials;
}

function arcTrials(ctx: TrialContext, maxTrials: number): RebuildEntry[] {
  const { stack, shape, rebuildCtx, soleMaskOf, floorScale } = ctx;
  const { trials, pushTrial } = trialCollector(ctx, maxTrials);
  // Part D: Arc Collapse — replace >= 4 small layers along a smooth polygon arc with 1–3 curved sprites.
  if (trials.length < maxTrials) {
    const arcs = findPolygonArcs(shape);
    const curved = arcs.length ? findCurvedMaterials(rebuildCtx.pool, rebuildCtx.white, rebuildCtx.threshold) : [];
    const smallArcCap = Math.max(0.14, floorScale * 2.8);
    for (let ai = 0; ai < arcs.length && trials.length < maxTrials; ai++) {
      const arc = arcs[ai];
      const pts = arc.points;
      const victims: number[] = [];
      for (let i = 0; i < stack.length; i++) {
        const p = stack[i];
        if (Math.min(Math.abs(p.sx), Math.abs(p.sy)) > smallArcCap) continue;
        if (soleMaskOf(p) > 20) continue;
        const c = toWorld(p, { x: p.m.originX + p.m.width / 2, y: p.m.originY + p.m.height / 2 });
        let near = false;
        for (let pi = 0; pi < pts.length - 1; pi++) {
          const a = pts[pi];
          const b = pts[pi + 1];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.hypot(dx, dy);
          if (len < 1e-3) continue;
          const along = ((c.x - a.x) * dx + (c.y - a.y) * dy) / len;
          const dist = ((c.y - a.y) * dx - (c.x - a.x) * dy) / len;
          if (along >= -0.2 && along <= len + 0.2 && dist >= -0.05 && dist <= 1.2) {
            near = true;
            break;
          }
        }
        if (near) victims.push(i);
      }
      if (victims.length < 4) continue;
      const dropSet = new Set(victims);
      const insertAt = victims[0];
      for (let ci = 0; ci < Math.min(2, curved.length) && trials.length < maxTrials; ci++) {
        const cs = curved[ci];
        const alongX = Math.abs(Math.cos(cs.arcAngle)) >= Math.abs(Math.sin(cs.arcAngle));
        for (const subCount of [2, 3, 1]) {
          const segCount = Math.min(subCount, Math.max(1, pts.length - 1));
          const perSub = (pts.length - 1) / segCount;
          const placed: Pose[] = [];
          for (let si = 0; si < segCount; si++) {
            const i0 = Math.floor(si * perSub);
            const i1 = Math.min(pts.length - 1, Math.max(i0 + 1, Math.ceil((si + 1) * perSub)));
            const p0 = pts[i0];
            const p1 = pts[i1];
            const cdx = p1.x - p0.x;
            const cdy = p1.y - p0.y;
            const chordLen = Math.hypot(cdx, cdy);
            if (chordLen < 0.2) continue;
            const chordAngle = Math.atan2(cdy, cdx);
            const nx = -cdy / chordLen;
            const ny = cdx / chordLen;
            let apex = { x: (p0.x + p1.x) * 0.5, y: (p0.y + p1.y) * 0.5 };
            let maxSag = 0;
            for (let j = i0 + 1; j < i1; j++) {
              const d = Math.abs((pts[j].x - p0.x) * nx + (pts[j].y - p0.y) * ny);
              if (d > maxSag) {
                maxSag = d;
                apex = pts[j];
              }
            }
            const alongScale = Math.max(floorScale, chordLen / Math.max(1, cs.arcSpan));
            const thinScale = Math.max(floorScale, alongScale / 4.2);
            let sx = alongX ? alongScale : thinScale;
            let sy = alongX ? thinScale : alongScale;
            if (sx > sy * 4.95) sx = sy * 4.95;
            if (sy > sx * 4.95) sy = sx * 4.95;
            const localAngle = Math.atan2(sy * Math.sin(cs.arcAngle), sx * Math.cos(cs.arcAngle));
            const p = place(cs.m, { x: apex.x + nx * 0.002, y: apex.y + ny * 0.002 }, sx, sy, chordAngle - localAngle, cs.arcMid);
            if (contained(p, shape)) placed.push(p);
          }
          if (!placed.length || placed.length >= victims.length) continue;
          pushTrial(`pD:a${ai}:c${ci}:s${subCount}`, replaceIndices(stack, dropSet, insertAt, placed));
        }
      }
    }
  }
  return trials;
}
