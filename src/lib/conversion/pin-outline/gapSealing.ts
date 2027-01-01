import { clamp } from '../../math';
import {
  distancePointToSegmentSquared,
  type EdgeBbox,
  type Vec2
} from '../pinOutlineGeometry';
import type { PinOutlineMaterialSpec } from '../pinOutlineMaterials';
import { tryPlaceFlatEdgeOnSegment, tryThinnedOnSegment } from './placement';
import { maxInwardExcursion } from './simplify';
import {
  EDGE_CONTAINMENT_PAD,
  MIN_ADAPTIVE_SCALE,
  type PlacedSegmentDeco
} from './types';

export interface PerimeterSample {
  x: number;
  y: number;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
  s: number;
}

export function buildPerimeterSamples(polygon: readonly Vec2[], step = 0.75): PerimeterSample[] {
  const samples: PerimeterSample[] = [];
  const n = polygon.length;
  let accumS = 0;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const tx = dx / len;
    const ty = dy / len;
    const nx = -ty;
    const ny = tx;
    const count = Math.max(1, Math.ceil(len / step));
    for (let k = 0; k < count; k += 1) {
      const t = k / count;
      samples.push({
        x: a.x + dx * t,
        y: a.y + dy * t,
        tx,
        ty,
        nx,
        ny,
        s: accumS + len * t
      });
    }
    accumS += len;
  }
  return samples;
}

interface PrecomputedBlackEdge {
  ax: number;
  ay: number;
  ux: number;
  uy: number;
  flatLen: number;
}

function precomputeBlackEdge(deco: PlacedSegmentDeco): PrecomputedBlackEdge | null {
  if (deco.blackThickness < 0.25) return null;
  const dx = deco.flatB.x - deco.flatA.x;
  const dy = deco.flatB.y - deco.flatA.y;
  const flatLen = Math.hypot(dx, dy);
  if (flatLen < 1e-5) return null;
  return {
    ax: deco.flatA.x,
    ay: deco.flatA.y,
    ux: dx / flatLen,
    uy: dy / flatLen,
    flatLen
  };
}

function isSampleCoveredByPrecomputedEdge(sample: PerimeterSample, edge: PrecomputedBlackEdge): boolean {
  const rx = sample.x - edge.ax;
  const ry = sample.y - edge.ay;
  const along = rx * edge.ux + ry * edge.uy;
  if (along < 0 || along > edge.flatLen) return false;
  return Math.abs(rx * -edge.uy + ry * edge.ux) <= 0.36;
}

function countNewlyCovered(
  candidate: PlacedSegmentDeco,
  samples: readonly PerimeterSample[],
  covered: Uint8Array
): number {
  const edge = precomputeBlackEdge(candidate);
  if (!edge) return 0;
  let hits = 0;
  for (let k = 0; k < samples.length; k += 1) {
    if (!covered[k] && isSampleCoveredByPrecomputedEdge(samples[k], edge)) {
      hits += 1;
    }
  }
  return hits;
}

function trySealSingleGapRun(
  runSamples: readonly PerimeterSample[],
  allSamples: readonly PerimeterSample[],
  covered: Uint8Array,
  sPerpTarget: number,
  material: PinOutlineMaterialSpec,
  polygon: readonly Vec2[],
  edgeBboxes: readonly EdgeBbox[]
): PlacedSegmentDeco[] {
  if (!runSamples.length) return [];
  const startSample = runSamples[0];
  const endSample = runSamples[runSamples.length - 1];
  const midSample = runSamples[runSamples.length >> 1];
  const chordLen = Math.hypot(endSample.x - startSample.x, endSample.y - startSample.y);
  const healthySealFloor = clamp(0.5 / Math.max(0.1, material.borderThickness), MIN_ADAPTIVE_SCALE, sPerpTarget);
  const dotTangents = startSample.tx * endSample.tx + startSample.ty * endSample.ty;

  // Candidate 1: chord across the uncovered gap (skip for sharp corners where a bisector cap fits better).
  if (chordLen >= 0.35 && dotTangents >= 0.5) {
    const { maxIn } = maxInwardExcursion(startSample, endSample, runSamples);
    const offset = Math.max(0, maxIn) + EDGE_CONTAINMENT_PAD;
    const ext = Math.min(4.5, Math.max(0.8, chordLen * 0.45));
    const extStart = { x: startSample.x - startSample.tx * ext, y: startSample.y - startSample.ty * ext };
    const extEnd = { x: endSample.x + endSample.tx * ext, y: endSample.y + endSample.ty * ext };

    const cands = [
      tryThinnedOnSegment(extStart, extEnd, sPerpTarget, healthySealFloor, offset, material, polygon, edgeBboxes),
      tryThinnedOnSegment(extStart, endSample, sPerpTarget, healthySealFloor, offset, material, polygon, edgeBboxes),
      tryThinnedOnSegment(startSample, extEnd, sPerpTarget, healthySealFloor, offset, material, polygon, edgeBboxes),
      tryThinnedOnSegment(startSample, endSample, sPerpTarget, healthySealFloor, offset, material, polygon, edgeBboxes),
      tryThinnedOnSegment(startSample, endSample, sPerpTarget, MIN_ADAPTIVE_SCALE, offset, material, polygon, edgeBboxes)
    ];
    let bestC1: PlacedSegmentDeco | null = null;
    let bestC1Hits = 0;
    for (const c of cands) {
      if (!c) continue;
      const hits = countNewlyCovered(c, allSamples, covered);
      if (hits > bestC1Hits || (hits > 0 && hits === bestC1Hits && bestC1 && c.blackThickness > bestC1.blackThickness)) {
        bestC1 = c;
        bestC1Hits = hits;
      }
    }
    if (bestC1 && bestC1Hits > 0) return [bestC1];
  }

  // Candidate 2: corner-bisector cap perpendicular to averaged inward normal at the gap midpoint,
  // choosing the placement that covers the MOST currently uncovered samples.
  const bnx = startSample.nx + midSample.nx + endSample.nx;
  const bny = startSample.ny + midSample.ny + endSample.ny;
  const bLen = Math.hypot(bnx, bny);
  if (bLen > 1e-4) {
    const baseNx = bnx / bLen;
    const baseNy = bny / bLen;
    const baseTx = baseNy;
    const baseTy = -baseNx;
    let bestCap: PlacedSegmentDeco | null = null;
    let bestCapHits = 0;
    let bestCapExtraIn = Infinity;
    for (const angleNudge of [0, 0.26, -0.26]) {
      const ca = Math.cos(angleNudge);
      const sa = Math.sin(angleNudge);
      const tx = baseTx * ca - baseTy * sa;
      const ty = baseTx * sa + baseTy * ca;
      for (const hl of [4.0, 2.5, 1.6, 1.0, 0.6]) {
        const capA = { x: midSample.x - tx * hl, y: midSample.y - ty * hl };
        const capB = { x: midSample.x + tx * hl, y: midSample.y + ty * hl };
        for (const extraIn of [0.08, 0.16, 0.26, 0.38, 0.5]) {
          const cand =
            tryThinnedOnSegment(capA, capB, Math.min(sPerpTarget, 0.9), healthySealFloor, extraIn, material, polygon, edgeBboxes) ??
            tryThinnedOnSegment(capA, capB, Math.min(sPerpTarget, 0.9), MIN_ADAPTIVE_SCALE, extraIn, material, polygon, edgeBboxes);
          if (!cand) continue;
          const hits = countNewlyCovered(cand, allSamples, covered);
          if (
            hits > bestCapHits ||
            (hits > 0 && hits === bestCapHits && extraIn < bestCapExtraIn)
          ) {
            bestCap = cand;
            bestCapHits = hits;
            bestCapExtraIn = extraIn;
          }
          break;
        }
      }
    }
    if (bestCap && bestCapHits > 0) return [bestCap];
  }

  // Candidate 3: sharp acute vertex tips — pick best incoming/outgoing arm that actually covers new samples.
  const results: PlacedSegmentDeco[] = [];
  const tryBestArm = (anchor: Vec2, tx: number, ty: number, dirSign: 1 | -1): PlacedSegmentDeco | null => {
    let bestArm: PlacedSegmentDeco | null = null;
    let bestHits = 0;
    let bestExtraIn = Infinity;
    for (const armLen of [8.0, 5.0, 3.0, 1.8, 1.0, 0.6]) {
      const pA = dirSign === 1 ? anchor : { x: anchor.x - tx * armLen, y: anchor.y - ty * armLen };
      const pB = dirSign === 1 ? { x: anchor.x + tx * armLen, y: anchor.y + ty * armLen } : anchor;
      for (const extraIn of [0.08, 0.18, 0.3, 0.44]) {
        const cand =
          tryPlaceFlatEdgeOnSegment(pA, pB, healthySealFloor, extraIn, true, material, polygon, edgeBboxes) ??
          tryPlaceFlatEdgeOnSegment(pA, pB, MIN_ADAPTIVE_SCALE, extraIn, true, material, polygon, edgeBboxes);
        if (!cand) continue;
        const hits = countNewlyCovered(cand, allSamples, covered);
        if (hits > bestHits || (hits > 0 && hits === bestHits && extraIn < bestExtraIn)) {
          bestArm = cand;
          bestHits = hits;
          bestExtraIn = extraIn;
        }
        break;
      }
    }
    return bestHits > 0 ? bestArm : null;
  };

  const inArm = tryBestArm(midSample, startSample.tx, startSample.ty, -1);
  if (inArm) results.push(inArm);
  const outArm = tryBestArm(midSample, endSample.tx, endSample.ty, 1);
  if (outArm) results.push(outArm);
  if (results.length > 0) return results;

  // Candidate 4: acute-tip micro-wedge fallback (for ~30 deg needle tips where wider pieces cannot fit
  // within strict 1.05 tolerance; tucks a solid >= 0.5px-black wedge strictly inside within 2.0 units of the tip).
  const solidTipSPerp = clamp(0.6 / Math.max(0.1, material.borderThickness), MIN_ADAPTIVE_SCALE, sPerpTarget);
  const axes: Array<[number, number]> = [];
  if (bLen > 1e-4) {
    const baseTx = bny / bLen;
    const baseTy = -bnx / bLen;
    for (const ang of [0, 0.35, -0.35]) {
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      axes.push([baseTx * ca - baseTy * sa, baseTx * sa + baseTy * ca]);
    }
  }
  axes.push([startSample.tx, startSample.ty], [endSample.tx, endSample.ty]);

  let bestTip: PlacedSegmentDeco | null = null;
  let bestTipDistSq = Infinity;
  for (const sPerpCand of [solidTipSPerp, MIN_ADAPTIVE_SCALE]) {
    for (const extraIn of [0.08, 0.18, 0.3, 0.44, 0.58]) {
      for (const [tx, ty] of axes) {
        for (const hl of [1.4, 0.9, 0.55, 0.35]) {
          const pA = { x: midSample.x - tx * hl, y: midSample.y - ty * hl };
          const pB = { x: midSample.x + tx * hl, y: midSample.y + ty * hl };
          const cand = tryPlaceFlatEdgeOnSegment(pA, pB, sPerpCand, extraIn, true, material, polygon, edgeBboxes);
          if (!cand || cand.blackThickness < 0.2) continue;
          const { distSq } = distancePointToSegmentSquared(
            midSample.x,
            midSample.y,
            cand.flatA.x,
            cand.flatA.y,
            cand.flatB.x,
            cand.flatB.y
          );
          if (distSq <= 0.68 * 0.68 && (distSq < bestTipDistSq || (bestTip && Math.abs(distSq - bestTipDistSq) < 0.05 && cand.blackThickness > bestTip.blackThickness))) {
            bestTip = cand;
            bestTipDistSq = distSq;
          }
        }
      }
      if (bestTip) break;
    }
    if (bestTip) break;
  }
  return bestTip ? [bestTip] : [];
}

/**
 * Seal any remaining boundary gaps (especially sharp convex corners, acute tips,
 * wrap-around joints, or tight curve bends) strictly inside the polygon.
 */
export function sealRemainingBoundaryGaps(
  samples: readonly PerimeterSample[],
  placed: PlacedSegmentDeco[],
  sPerpTarget: number,
  material: PinOutlineMaterialSpec,
  polygon: readonly Vec2[],
  edgeBboxes: readonly EdgeBbox[],
  maxLayers: number
): number {
  const n = samples.length;
  if (!n) return 1;
  const covered = new Uint8Array(n);
  let coveredCount = 0;
  const initialEdges: PrecomputedBlackEdge[] = [];
  for (let i = 0; i < placed.length; i += 1) {
    const edge = precomputeBlackEdge(placed[i]);
    if (edge) initialEdges.push(edge);
  }
  for (let i = 0; i < n; i += 1) {
    const sample = samples[i];
    for (let j = 0; j < initialEdges.length; j += 1) {
      if (isSampleCoveredByPrecomputedEdge(sample, initialEdges[j])) {
        covered[i] = 1;
        coveredCount += 1;
        break;
      }
    }
  }

  for (let pass = 0; pass < 4 && coveredCount < n && placed.length < maxLayers; pass += 1) {
    // Rotate scan start to a covered sample so wrap-around gaps crossing 0..n-1 are merged into one run.
    let startOffset = 0;
    while (startOffset < n && !covered[startOffset]) {
      startOffset += 1;
    }
    if (startOffset === n) startOffset = 0;

    let addedInPass = 0;
    let scanned = 0;
    while (scanned < n && placed.length < maxLayers) {
      const idx = (startOffset + scanned) % n;
      if (covered[idx]) {
        scanned += 1;
        continue;
      }

      const runIndices: number[] = [];
      while (scanned < n && !covered[(startOffset + scanned) % n]) {
        runIndices.push((startOffset + scanned) % n);
        scanned += 1;
      }

      // Split at actual corners (dot < 0.72) or genuinely long straight runs (> 14 units).
      const subRuns: number[][] = [];
      const queue: number[][] = [runIndices];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (cur.length >= 5) {
          const first = samples[cur[0]];
          const last = samples[cur[cur.length - 1]];
          const approxLen = cur.length * 0.5;
          const dot = first.tx * last.tx + first.ty * last.ty;
          if (dot < 0.72 || approxLen > 14.0) {
            let splitAt = cur.length >> 1;
            if (dot < 0.72) {
              let minDot = 1;
              for (let k = 1; k < cur.length - 1; k += 1) {
                const prev = samples[cur[k - 1]];
                const next = samples[cur[k + 1]];
                const localDot = prev.tx * next.tx + prev.ty * next.ty;
                if (localDot < minDot) {
                  minDot = localDot;
                  splitAt = k;
                }
              }
            }
            if (splitAt > 0 && splitAt < cur.length - 1) {
              queue.unshift(cur.slice(0, splitAt + 1), cur.slice(splitAt));
              continue;
            }
          }
        }
        subRuns.push(cur);
      }

      for (const sub of subRuns) {
        if (placed.length >= maxLayers) break;
        const stillUncovered = sub.filter((k) => !covered[k]);
        if (!stillUncovered.length) continue;
        const subSamples = stillUncovered.map((k) => samples[k]);
        const sealers = trySealSingleGapRun(subSamples, samples, covered, sPerpTarget, material, polygon, edgeBboxes);
        for (const sealer of sealers) {
          if (placed.length >= maxLayers) break;
          const strictHits = countNewlyCovered(sealer, samples, covered);
          if (strictHits > 0) {
            placed.push(sealer);
            addedInPass += 1;
            const sealerEdge = precomputeBlackEdge(sealer);
            if (sealerEdge) {
              for (let k = 0; k < n; k += 1) {
                if (!covered[k] && isSampleCoveredByPrecomputedEdge(samples[k], sealerEdge)) {
                  covered[k] = 1;
                  coveredCount += 1;
                }
              }
            }
          } else if (sealer.blackThickness >= 0.2) {
            // Acute-tip micro-wedge fallback: accept only if flush within 0.68 local units of an uncovered sample.
            let nearHits = 0;
            for (const k of stillUncovered) {
              if (covered[k]) continue;
              const { distSq } = distancePointToSegmentSquared(
                samples[k].x,
                samples[k].y,
                sealer.flatA.x,
                sealer.flatA.y,
                sealer.flatB.x,
                sealer.flatB.y
              );
              if (distSq <= 0.68 * 0.68) nearHits += 1;
            }
            if (nearHits > 0) {
              placed.push(sealer);
              addedInPass += 1;
              for (let k = 0; k < n; k += 1) {
                if (covered[k]) continue;
                const { distSq } = distancePointToSegmentSquared(
                  samples[k].x,
                  samples[k].y,
                  sealer.flatA.x,
                  sealer.flatA.y,
                  sealer.flatB.x,
                  sealer.flatB.y
                );
                if (distSq <= 0.68 * 0.68) {
                  covered[k] = 1;
                  coveredCount += 1;
                }
              }
            }
          }
        }
      }
    }

    if (addedInPass === 0) break;
  }

  return coveredCount / n;
}
