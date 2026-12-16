import { clamp } from '../../math';
import type { BlackFillMaterial } from '../blackAreaFillMaterials';
import {
  evaluatePlacementWithMasks,
  paintCandidateBlackIntoMask
} from './evaluationAndRaster';
import {
  MAX_SOLVER_SCALE,
  MIN_SOLVER_SCALE,
  SOLID_TRANSMITTANCE_THRESHOLD,
  UNIFIED_CONFIG,
  type FillGrid,
  type FrontierAnchor,
  type PlacedCandidate,
  type PlacementPose,
  type WorldAabb
} from './types';
import {
  findNearestPolygonEdgeAndCorner,
  insertTopCandidateSeed,
  makeFlushWallPose,
  makePoseForAnchor,
  refineCandidateWithMasks,
  refineMicroCandidateWithMasks
} from './wavefrontSearch';

export function makeBlackCenteredPose(
  material: BlackFillMaterial,
  wx: number,
  wy: number,
  dirX: number,
  dirY: number,
  flipX: 1 | -1,
  angleOffsetRad: number,
  scaleXMag: number,
  scaleYMag: number
): PlacementPose {
  const sx = flipX * scaleXMag;
  const sy = scaleYMag;
  const targetAngle = Math.atan2(dirY, dirX);
  const baseAngle = targetAngle - Math.atan2(material.blackTipDirY * sy, material.blackTipDirX * sx);
  const rotationRad = baseAngle + angleOffsetRad;
  const cos = Math.cos(rotationRad);
  const sin = Math.sin(rotationRad);
  const rTipX = cos * (material.blackTipX * sx) - sin * (material.blackTipY * sy);
  const rTipY = sin * (material.blackTipX * sx) + cos * (material.blackTipY * sy);
  return {
    x: wx - rTipX,
    y: wy - rTipY,
    scaleX: sx,
    scaleY: sy,
    rotationRad
  };
}

/**
 * Stage 1C Exhaustive Single-Cell & Acute-Tip Micro-Sealer:
 * Scans remaining uncovered frontier cells closest to `maskSafe` and tries both
 * ultra-micro flush-wall placements and black-centered cell-targeted placements
 * down to `MIN_SOLVER_SCALE = 0.002` to push coverage all the way to 100%.
 */
export function findExhaustiveCellPlacement(
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number,
  failedCells: Uint8Array,
  prioritizeNearSafe = false
): PlacedCandidate | null {
  const { width, height, maskUncovered, maskSafe, distToOutside, originX, originY, step } = grid;
  const candidates: Array<{ gx: number; gy: number; wx: number; wy: number; nx: number; ny: number; distSafe: number; clearance: number }> = [];

  for (let gy = 1; gy < height - 1; gy += 1) {
    const row = gy * width;
    for (let gx = 1; gx < width - 1; gx += 1) {
      const idx = row + gx;
      if (maskUncovered[idx] === 0 || failedCells[idx] === 1) continue;

      let bestSafeDistSq = Infinity;
      let sx = 0;
      let sy = 0;
      for (let dy = -5; dy <= 5; dy += 1) {
        const ny = gy + dy;
        if (ny < 0 || ny >= height) continue;
        const nRow = ny * width;
        for (let dx = -5; dx <= 5; dx += 1) {
          const nx = gx + dx;
          if (nx < 0 || nx >= width) continue;
          if (maskSafe[nRow + nx] === 1) {
            const dSq = dx * dx + dy * dy;
            if (dSq < bestSafeDistSq) {
              bestSafeDistSq = dSq;
              sx = nx;
              sy = ny;
            }
          }
        }
      }

      if (!Number.isFinite(bestSafeDistSq)) continue;
      const vx = gx - sx;
      const vy = gy - sy;
      const vLen = Math.hypot(vx, vy) || 1;
      candidates.push({
        gx,
        gy,
        wx: originX + (gx + 0.5) * step,
        wy: originY + (gy + 0.5) * step,
        nx: vx / vLen,
        ny: vy / vLen,
        distSafe: Math.sqrt(bestSafeDistSq) * step,
        clearance: Math.max(0.05, distToOutside[idx])
      });
    }
  }

  if (!candidates.length) return null;

  candidates.sort((a, b) => {
    const aStarted = grid.blackTransmittance[a.gy * width + a.gx] < 0.99 ? 0 : 1;
    const bStarted = grid.blackTransmittance[b.gy * width + b.gx] < 0.99 ? 0 : 1;
    if (aStarted !== bStarted) return aStarted - bStarted;
    if (prioritizeNearSafe) {
      return a.distSafe - b.distSafe || b.clearance - a.clearance;
    }
    return b.clearance - a.clearance || a.distSafe - b.distSafe;
  });

  const topSolidSeeds: PlacedCandidate[] = [];
  let bestFringeSeed: PlacedCandidate | null = null;
  const insertSeed = (cand: PlacedCandidate) => {
    if (cand.newBlack <= 0) return;
    if (cand.newBlack >= 1) {
      insertTopCandidateSeed(topSolidSeeds, cand, 3);
    } else if (!bestFringeSeed || cand.newBlack > bestFringeSeed.newBlack) {
      bestFringeSeed = cand;
    }
  };

  const poolLimit = Math.min(materials.length, 3);
  const fineScales = [0.65, 0.25, 0.09, 0.03, 0.008, 0.003];
  const wallAspects = [1.0, 3.0, 0.33] as const;
  const cornerAspects = [1.0, 3.0, 0.33, 4.5, 0.22] as const;
  const wallAngles = [0, Math.PI * 0.5, -Math.PI * 0.5] as const;
  const cornerAngles = [0, Math.PI * 0.5, -Math.PI * 0.5, Math.PI] as const;

  let cellsScanned = 0;
  let solidCellsChecked = 0;
  for (const cell of candidates) {
    let cellProducedSeed = false;
    const edge = findNearestPolygonEdgeAndCorner(cell.wx, cell.wy, grid.targetPoly);
    const cellAspects = edge.hasCorner ? cornerAspects : wallAspects;
    const cellAngles = edge.hasCorner ? cornerAngles : wallAngles;
    const anchor: FrontierAnchor = {
      x: cell.wx,
      y: cell.wy,
      nx: cell.nx,
      ny: cell.ny,
      clearance: cell.clearance
    };

    for (let m = 0; m < poolLimit; m += 1) {
      const material = materials[m];
      for (const flipX of [1, -1] as const) {
        for (const angleOffset of cellAngles) {
          for (const sRaw of fineScales) {
            const sBase = clamp(sRaw, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
            for (const aspect of cellAspects) {
              const sxMag = clamp(sBase * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              const syMag = clamp(sBase / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              const minToBeat = topSolidSeeds.length >= 3 ? topSolidSeeds[topSolidSeeds.length - 1].newBlack : 0;

              const outX = edge.hasCorner ? -edge.bx : -edge.enx;
              const outY = edge.hasCorner ? -edge.by : -edge.eny;
              const poseW = makeFlushWallPose(
                material,
                anchor,
                outX,
                outY,
                edge.distToEdge,
                flipX,
                angleOffset,
                sxMag,
                syMag,
                0.02
              );
              const scoreW = evaluatePlacementWithMasks(
                material,
                poseW,
                grid,
                grid.maskSafe,
                grid.maskUncovered,
                positionRange,
                minToBeat,
                true,
                grid.blackTransmittance
              );
              if (scoreW > 0) {
                cellProducedSeed = true;
                insertSeed({ material, pose: poseW, newBlack: scoreW });
                if (scoreW >= 1) continue;
              }

              const poseC = makeBlackCenteredPose(
                material,
                cell.wx,
                cell.wy,
                cell.nx,
                cell.ny,
                flipX,
                angleOffset,
                sxMag,
                syMag
              );
              const scoreC = evaluatePlacementWithMasks(
                material,
                poseC,
                grid,
                grid.maskSafe,
                grid.maskUncovered,
                positionRange,
                minToBeat,
                true,
                grid.blackTransmittance
              );
              if (scoreC > 0) {
                cellProducedSeed = true;
                insertSeed({ material, pose: poseC, newBlack: scoreC });
              }
            }
          }
        }
      }
    }
    cellsScanned += 1;
    if (topSolidSeeds.length > 0 && topSolidSeeds[0].newBlack >= 4) break;
    if (topSolidSeeds.length > 0) {
      solidCellsChecked += 1;
      if (solidCellsChecked >= 3) break;
    } else if (bestFringeSeed && cellsScanned >= 160) {
      break;
    }
    if (!cellProducedSeed) {
      failedCells[cell.gy * width + cell.gx] = 1;
    }
  }

  const seedsToRefine = topSolidSeeds.length > 0
    ? topSolidSeeds.slice(0, 2)
    : bestFringeSeed
      ? [bestFringeSeed]
      : [];
  if (!seedsToRefine.length) return null;

  let winner: PlacedCandidate | null = null;
  for (const seed of seedsToRefine) {
    const refined = refineMicroCandidateWithMasks(
      seed,
      grid,
      grid.maskSafe,
      grid.maskUncovered,
      positionRange,
      grid.blackTransmittance
    );
    if (!winner || refined.newBlack > winner.newBlack) {
      winner = refined;
    }
  }

  return winner && winner.newBlack > 0 ? winner : null;
}

export function computeUniqueContributions(
  placed: readonly PlacedCandidate[],
  grid: FillGrid
): { counts: Int32Array; owner: Int32Array } {
  const total = grid.width * grid.height;
  // -1 = uncovered, >= 0 = unique owner layer index, -2 = covered by 2+ layers
  const owner = new Int32Array(total);
  owner.fill(-1);
  const counts = new Int32Array(placed.length);

  for (let i = 0; i < placed.length; i += 1) {
    const { material, pose } = placed[i];
    const cos = Math.cos(pose.rotationRad);
    const sin = Math.sin(pose.rotationRad);
    const a = cos * pose.scaleX;
    const b = sin * pose.scaleX;
    const c = -sin * pose.scaleY;
    const d = cos * pose.scaleY;
    const det = a * d - b * c;
    if (Math.abs(det) <= 1e-12) continue;

    const ob = material.opaqueBox;
    const x0 = a * ob.minX + c * ob.minY + pose.x;
    const y0 = b * ob.minX + d * ob.minY + pose.y;
    const x1 = a * ob.maxX + c * ob.minY + pose.x;
    const y1 = b * ob.maxX + d * ob.minY + pose.y;
    const x2 = a * ob.minX + c * ob.maxY + pose.x;
    const y2 = b * ob.minX + d * ob.maxY + pose.y;
    const x3 = a * ob.maxX + c * ob.maxY + pose.x;
    const y3 = b * ob.maxX + d * ob.maxY + pose.y;

    const gx0 = Math.max(0, Math.floor((Math.min(x0, x1, x2, x3) - grid.originX) * grid.invStep));
    const gx1 = Math.min(grid.width - 1, Math.floor((Math.max(x0, x1, x2, x3) - grid.originX) * grid.invStep));
    const gy0 = Math.max(0, Math.floor((Math.min(y0, y1, y2, y3) - grid.originY) * grid.invStep));
    const gy1 = Math.min(grid.height - 1, Math.floor((Math.max(y0, y1, y2, y3) - grid.originY) * grid.invStep));

    const invDet = 1 / det;
    const matW = material.width;
    const matH = material.height;
    const matOriginX = material.originX;
    const matOriginY = material.originY;
    const blackAlpha = material.blackAlpha;
    const maskTarget = grid.maskTarget;
    const gridW = grid.width;
    const step = grid.step;

    for (let gy = gy0; gy <= gy1; gy += 1) {
      const wy = grid.originY + (gy + 0.5) * step;
      const dy = wy - pose.y;
      const row = gy * gridW;
      for (let gx = gx0; gx <= gx1; gx += 1) {
        const idx = row + gx;
        if (maskTarget[idx] === 0) continue;
        const wx = grid.originX + (gx + 0.5) * step;
        const dx = wx - pose.x;
        const lx = (d * dx - c * dy) * invDet;
        const ly = (-b * dx + a * dy) * invDet;
        const px = Math.floor(lx - matOriginX);
        const py = Math.floor(ly - matOriginY);
        if (px < 0 || px >= matW || py < 0 || py >= matH) continue;
        if (blackAlpha[py * matW + px] === 0) continue;

        const prev = owner[idx];
        if (prev === -1) {
          owner[idx] = i;
          counts[i] += 1;
        } else if (prev >= 0 && prev !== i) {
          counts[prev] -= 1;
          owner[idx] = -2;
        }
      }
    }
  }

  return { counts, owner };
}

export function buildGapMaskForRemoval(
  placed: readonly PlacedCandidate[],
  removedIndices: ReadonlySet<number>,
  grid: FillGrid,
  previousCoverage?: Uint8Array
): { gapMask: Uint8Array; gapCount: number; gapAabb: WorldAabb; centroidX: number; centroidY: number } {
  const total = grid.width * grid.height;
  const covered = new Uint8Array(total);
  const trans = new Float32Array(total);
  trans.fill(1);
  for (let i = 0; i < placed.length; i += 1) {
    if (removedIndices.has(i)) continue;
    paintCandidateBlackIntoMask(placed[i].material, placed[i].pose, grid, covered, undefined, trans);
  }

  const gapMask = new Uint8Array(total);
  let gapCount = 0;
  let sumX = 0;
  let sumY = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const gw = grid.width;
  const gh = grid.height;
  const step = grid.step;
  const maskTarget = grid.maskTarget;

  for (let gy = 0; gy < gh; gy += 1) {
    const wy = grid.originY + (gy + 0.5) * step;
    const row = gy * gw;
    for (let gx = 0; gx < gw; gx += 1) {
      const idx = row + gx;
      if (maskTarget[idx] === 1 && (!previousCoverage || previousCoverage[idx]) && covered[idx] === 0 && trans[idx] > SOLID_TRANSMITTANCE_THRESHOLD) {
        gapMask[idx] = 1;
        gapCount += 1;
        const wx = grid.originX + (gx + 0.5) * step;
        sumX += wx;
        sumY += wy;
        if (wx < minX) minX = wx;
        if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy;
        if (wy > maxY) maxY = wy;
      }
    }
  }

  return {
    gapMask,
    gapCount,
    gapAabb: { minX, minY, maxX, maxY },
    centroidX: gapCount > 0 ? sumX / gapCount : 0,
    centroidY: gapCount > 0 ? sumY / gapCount : 0
  };
}

export function findSingleReplacementForGap(
  gapMask: Uint8Array,
  gapCount: number,
  gapAabb: WorldAabb,
  centroidX: number,
  centroidY: number,
  safeMaskAbove: Uint8Array,
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number
): PlacedCandidate | null {
  if (gapCount <= 0 || !Number.isFinite(gapAabb.minX)) return null;

  const gxC = clamp(Math.floor((centroidX - grid.originX) * grid.invStep), 0, grid.width - 1);
  const gyC = clamp(Math.floor((centroidY - grid.originY) * grid.invStep), 0, grid.height - 1);
  const searchR = Math.max(6, Math.round(12 / grid.step));
  let sx = 0;
  let sy = 0;
  let sc = 0;
  for (let ny = Math.max(0, gyC - searchR); ny <= Math.min(grid.height - 1, gyC + searchR); ny += 1) {
    const r = ny * grid.width;
    for (let nx = Math.max(0, gxC - searchR); nx <= Math.min(grid.width - 1, gxC + searchR); nx += 1) {
      if (safeMaskAbove[r + nx] === 1) {
        sx += grid.originX + (nx + 0.5) * grid.step;
        sy += grid.originY + (ny + 0.5) * grid.step;
        sc += 1;
      }
    }
  }
  let nx = 1;
  let ny = 0;
  if (sc > 0) {
    const vx = centroidX - sx / sc;
    const vy = centroidY - sy / sc;
    const len = Math.hypot(vx, vy);
    if (len > 1e-4) {
      nx = vx / len;
      ny = vy / len;
    }
  }

  const gapSpan = Math.max(grid.step * 4, Math.hypot(gapAabb.maxX - gapAabb.minX, gapAabb.maxY - gapAabb.minY));
  const anchor: FrontierAnchor = {
    x: centroidX,
    y: centroidY,
    nx,
    ny,
    clearance: Math.max(grid.step, grid.distToOutside[gyC * grid.width + gxC])
  };

  let best: PlacedCandidate | null = null;
  const poolLimit = Math.min(materials.length, 6);
  const tuckOffsets = [
    -Math.max(grid.step, 1.0),
    -Math.max(grid.step * 3.0, 3.5)
  ];
  const aspects = [1.0, 1.75, 0.57] as const;

  for (let m = 0; m < poolLimit; m += 1) {
    const material = materials[m];
    const matSpan = Math.max(4, material.opaqueRadius * 2);
    const baseScale = clamp((gapSpan * 1.25) / matSpan, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
    const scales = [
      baseScale,
      clamp(baseScale * 1.45, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE)
    ];

    for (const flipX of [1, -1] as const) {
      for (const angleOffset of UNIFIED_CONFIG.angleOffsets) {
        for (const s of scales) {
          for (const aspect of aspects) {
            const sxMag = clamp(s * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
            const syMag = clamp(s / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
            const minToBeat = best ? best.newBlack : 0;

            for (const tuck of tuckOffsets) {
              const pose = makePoseForAnchor(material, anchor, flipX, angleOffset, sxMag, syMag, tuck);
              const score = evaluatePlacementWithMasks(
                material,
                pose,
                grid,
                safeMaskAbove,
                gapMask,
                positionRange,
                minToBeat,
                true
              );
              if (score > minToBeat) {
                best = { material, pose, newBlack: score };
                break;
              }
              if (score === 0) break;
            }
          }
        }
      }
    }
  }

  if (!best) return null;
  return refineCandidateWithMasks(best, grid, safeMaskAbove, gapMask, positionRange);
}
