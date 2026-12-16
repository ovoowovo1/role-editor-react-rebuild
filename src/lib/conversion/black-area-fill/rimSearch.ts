import { PIXEL_BLACK, type BlackFillMaterial } from '../blackAreaFillMaterials';
import { makeSafeCenteredPose } from './bootstrapPlacement';
import { applyWinnerToGrid, evaluatePlacementWithMasks } from './evaluationAndRaster';
import { createMulberry32, isPointInsideTarget, pointInMask, pointStrictlyInSafeMask } from './gridAndGeometry';
import { computeSafeInteriorInfo } from './interiorAnalysis';
import type { FillGrid, PlacedCandidate, PlacementPose } from './types';
import type { Gap } from './visibleGaps';
import { findNearestPolygonEdgeAndCorner, insertTopCandidateSeed, makeFlushWallPose, refineCandidateWithMasks } from './wavefrontSearch';

// A thick, continuous rim can hide the next core even if its colour centroid
// nearly coincides with the black centroid. Measure usable 2x2 blocks per core area.
function rimProfile(m: BlackFillMaterial) {
  const { nonBlackBox: box } = m;
  const w = box.maxX - box.minX + 2, h = box.maxY - box.minY + 2;
  const points: number[] = [];
  for (let i = 0; i < m.classes.length; i++) {
    if (m.classes[i] !== PIXEL_BLACK) continue;
    points.push(m.originX + i % m.width + 0.5, m.originY + Math.floor(i / m.width) + 0.5);
  }
  const samples: number[] = [];
  for (let j = 0; j < 64; j++) {
    const i = Math.floor((j + 0.5) * m.blackCount / 64) * 2;
    samples.push(points[i], points[i + 1]);
  }
  // Long convex-hull facets are useful tangents even on a curved rim.
  const facets = m.opaqueHull.map((p, i) => {
    const q = m.opaqueHull[(i + 1) % m.opaqueHull.length];
    const dx = q.x - p.x, dy = q.y - p.y;
    return { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, dx, dy, len: Math.hypot(dx, dy) };
  }).sort((a, b) => b.len - a.len).slice(0, 4);
  return { material: m, w, h, samples, facets, quality: m.rimQuality };
}

export function selectRims(materials: readonly BlackFillMaterial[]) {
  return materials.map(rimProfile).sort((a, b) => b.quality - a.quality).slice(0, 4);
}

type Rim = ReturnType<typeof rimProfile>;
type Offer = (rim: Rim, pose: PlacementPose) => void;

function proposeCoreFits(grid: FillGrid, rims: Rim[], angles: readonly number[], hasGaps: boolean, offer: Offer) {
  const { seeds, pcaAngle } = computeSafeInteriorInfo(grid);
  for (const seed of seeds) {
    const dir = Math.atan2(seed.ny, seed.nx);
    for (const rim of rims) {
      const { material: m, w, h } = rim;
      const diameter = 2 * seed.rSafe;
      for (const angle of [pcaAngle, dir, ...angles.slice(0, 2)]) {
        for (let k = 0; k < 4; k++) {
          for (const ratio of [1, 1.7, 2.8, 0.55]) {
            for (const factor of [0.96, 0.78]) {
              const sx = diameter * factor * Math.max(1, ratio) / w;
              const sy = diameter * factor * Math.max(1, 1 / ratio) / h;
              offer(rim, makeSafeCenteredPose(m, seed.x, seed.y, angle, 1, k * Math.PI / 2, sx, sy));
            }
          }
        }
      }
      for (let k = 0; k < 12; k++) {
        for (const s of [0.4, 0.47, 0.54]) {
          offer(rim, makeSafeCenteredPose(m, seed.x, seed.y, dir, 1, k * Math.PI / 6, s, s));
        }
      }
    }
  }

  // Fit a core at scattered points inside the growing mask, not just at its
  // widest ridge. Binary search proposes a scale; concavities and holes are
  // still checked by the full raster audit before accepting the placement.
  if (hasGaps) {
    const random = createMulberry32(grid.safePixels + grid.targetPixels);
    const safe: number[] = [];
    for (let i = 0; i < grid.maskSafe.length; i++) if (grid.maskSafe[i]) safe.push(i);
    for (let j = 0; j < 24 && safe.length; j++) {
      const i = safe[Math.floor(random() * safe.length)];
      const x = grid.originX + (i % grid.width + 0.5) * grid.step;
      const y = grid.originY + (Math.floor(i / grid.width) + 0.5) * grid.step;
      for (const rim of rims.slice(0, 2)) {
        const m = rim.material;
        for (let k = 0; k < 16; k++) {
          const angle = pcaAngle + k * Math.PI / 8;
          const cos = Math.cos(angle), sin = Math.sin(angle);
          for (const ratio of [0.4, 1, 2.5]) {
            let lo = 0, hi = Math.min(5, 5 / ratio, 3 * Math.sqrt(grid.safePixels) * grid.step / Math.sqrt(rim.w * rim.h * ratio));
            for (let pass = 0; pass < 6; pass++) {
              const s = (lo + hi) / 2;
              const fits = (px: number, py: number, core: boolean) => {
                const dx = (px - m.nonBlackCentroidX) * s * ratio, dy = (py - m.nonBlackCentroidY) * s;
                const wx = x + cos * dx - sin * dy, wy = y + sin * dx + cos * dy;
                return core ? pointStrictlyInSafeMask(grid, grid.maskSafe, wx, wy) : isPointInsideTarget(grid, wx, wy);
              };
              if (m.nonBlackHull.every(p => fits(p.x, p.y, true)) && m.opaqueHull.every(p => fits(p.x, p.y, false))) lo = s;
              else hi = s;
            }
            if (lo > 0) offer(rim, makeSafeCenteredPose(m, x, y, angle, 1, 0, lo * ratio * 0.97, lo * 0.97));
          }
        }
      }
    }
  }
}

function proposeContourFits(grid: FillGrid, rims: Rim[], gaps: readonly Gap[], offer: Offer) {
  // Cover a whole side of a seam in one placement. Match the transformed
  // facet (not the sprite origin) to the local tangent and stretch along it.
  const { width, maskUncovered, step } = grid;
  const edgeCells: number[] = [];
  for (let i = 0; i < maskUncovered.length; i++) {
    if (maskUncovered[i] && grid.distToOutside[i] <= step * 1.01) edgeCells.push(i);
  }
  const stride = Math.max(1, Math.ceil(edgeCells.length / 24));
  for (let j = 0; j < edgeCells.length; j += stride) {
    const i = edgeCells[j];
    const x = grid.originX + (i % width + 0.5) * step;
    const y = grid.originY + (Math.floor(i / width) + 0.5) * step;
    const { enx, eny, distToEdge } = findNearestPolygonEdgeAndCorner(x, y, grid.targetPoly);
    const tangent = Math.atan2(-enx, eny);
    for (const rim of rims.slice(0, 3)) {
      for (const f of rim.facets) {
        for (const stretch of [1, 4.8]) {
          const ax = Math.abs(f.dx) > Math.abs(f.dy) ? stretch : 1;
          const ay = ax === 1 ? stretch : 1;
          const rotationRad = tangent - Math.atan2(f.dy * ay, f.dx * ax);
          const cos = Math.cos(rotationRad), sin = Math.sin(rotationRad);
          for (const length of [3, 5, 8, 12, 18, 28]) {
            const scale = length / Math.max(ax * rim.material.width, ay * rim.material.height);
            const scaleX = ax * scale, scaleY = ay * scale;
            const inset = Math.min(0.045, Math.max(0.006, Math.max(scaleX, scaleY) * 0.075));
            offer(rim, {
              x: x + enx * (inset - distToEdge) - cos * f.x * scaleX + sin * f.y * scaleY,
              y: y + eny * (inset - distToEdge) - sin * f.x * scaleX - cos * f.y * scaleY,
              rotationRad, scaleX, scaleY
            });
          }
        }
      }
    }
  }
  for (const gap of gaps.slice(0, 6)) {
    const edge = findNearestPolygonEdgeAndCorner(gap.x, gap.y, grid.targetPoly);
    const anchor = { ...gap, nx: -edge.enx, ny: -edge.eny, clearance: gap.depth };
    for (const rim of rims) {
      const m = rim.material;
      for (const aspect of [1, 2, 4, 0.25, 0.5]) {
        for (const span of [gap.span, gap.depth * 5, gap.depth * 9, 6, 12]) {
          const scale = span / (2 * m.opaqueRadius);
          const sx = scale * Math.sqrt(aspect), sy = scale / Math.sqrt(aspect);
          for (const angle of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
            offer(rim, makeFlushWallPose(m, anchor, anchor.nx, anchor.ny, edge.distToEdge, 1, angle, sx, sy, 0.045));
            if (gap.interior) {
              const pose = makeSafeCenteredPose(m, gap.x, gap.y, gap.angle, 1, angle, sx, sy);
              const dx = m.blackTipX - m.nonBlackCentroidX, dy = m.blackTipY - m.nonBlackCentroidY;
              pose.x -= Math.cos(pose.rotationRad) * dx * sx - Math.sin(pose.rotationRad) * dy * sy;
              pose.y -= Math.sin(pose.rotationRad) * dx * sx + Math.cos(pose.rotationRad) * dy * sy;
              offer(rim, pose);
            }
          }
        }
      }
    }
  }
}

/** Use cheap sample estimates to consider many core positions, but only accept
 * placements after the ordinary polygon, safe-mask and bilinear checks. */
export function searchRims(
  grid: FillGrid, rims: Rim[], range: number,
  gaps: readonly Gap[], edgeMode: boolean, angles: readonly number[],
  fallback: PlacedCandidate | null
): PlacedCandidate | null {
  const candidates: PlacedCandidate[] = [];
  const shortlist = 28;
  const offer = (rim: Rim, pose: PlacementPose) => {
    const { material: m, samples } = rim;
    const { scaleX, scaleY, rotationRad, x, y } = pose;
    const area = Math.abs(scaleX * scaleY) * m.blackCount / (grid.step * grid.step);
    const cutoff = candidates.length === shortlist ? candidates[shortlist - 1].newBlack : 0;
    if (area <= cutoff) return;
    const cos = Math.cos(rotationRad), sin = Math.sin(rotationRad);
    const a = scaleX * cos, b = scaleX * sin, c = -scaleY * sin, d = scaleY * cos;
    for (const p of m.nonBlackHull) {
      if (!pointStrictlyInSafeMask(grid, grid.maskSafe, x + a * p.x + c * p.y, y + b * p.x + d * p.y)) return;
    }
    for (const p of m.opaqueHull) {
      if (!isPointInsideTarget(grid, x + a * p.x + c * p.y, y + b * p.x + d * p.y)) return;
    }
    let hits = 0;
    for (let j = 0; j < samples.length; j += 2) {
      if (pointInMask(grid, grid.maskUncovered, x + a * samples[j] + c * samples[j + 1], y + b * samples[j] + d * samples[j + 1])) hits++;
    }
    const estimate = area * hits / 64;
    if (estimate > cutoff) insertTopCandidateSeed(candidates, { material: m, pose, newBlack: estimate }, shortlist);
  };

  proposeCoreFits(grid, rims, angles, gaps.length > 0, offer);
  if (edgeMode) proposeContourFits(grid, rims, gaps, offer);

  const top: PlacedCandidate[] = [];
  for (const { material, pose } of candidates) {
    const score = evaluatePlacementWithMasks(material, pose, grid, grid.maskSafe, grid.maskUncovered, range, 0, true, grid.blackTransmittance);
    if (score >= 1) insertTopCandidateSeed(top, { material, pose, newBlack: score }, 3);
  }
  const options = top.map(seed => refineCandidateWithMasks(seed, grid, grid.maskSafe, grid.maskUncovered, range, {
    blackTransmittance: grid.blackTransmittance, posSteps: [grid.step * 3, grid.step, grid.step * 0.4]
  }));
  if (fallback) options.push(fallback);
  let winner: PlacedCandidate | null = null, best = -Infinity;
  for (const cand of options) {
    const sim = { ...grid, maskSafe: grid.maskSafe.slice(), maskUncovered: grid.maskUncovered.slice(),
      blackTransmittance: grid.blackTransmittance.slice(), subSafeTrans: grid.subSafeTrans.slice() };
    const gain = applyWinnerToGrid(cand.material, cand.pose, sim);
    const unlocked = sim.safePixels - grid.safePixels;
    let nextGain = 0;
    for (const next of options) {
      if (next === cand) continue;
      nextGain = Math.max(nextGain, evaluatePlacementWithMasks(next.material, next.pose, sim, sim.maskSafe,
        sim.maskUncovered, range, nextGain, true, sim.blackTransmittance));
    }
    const footprint = cand.material.blackCount * Math.abs(cand.pose.scaleX * cand.pose.scaleY) / grid.step ** 2;
    let contour = 0;
    if (edgeMode) {
      for (let i = 0; i < grid.maskUncovered.length; i++) {
        if (grid.maskUncovered[i] && !sim.maskUncovered[i] && grid.distToOutside[i] <= grid.step * 2) contour++;
      }
    }
    const score = gain + 0.35 * contour + 0.4 * unlocked + 0.25 * nextGain - 0.025 * Math.max(0, footprint - gain);
    if (score > best) { best = score; winner = cand; }
  }
  return winner;
}
