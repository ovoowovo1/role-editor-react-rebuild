import { clamp } from '../../math';
import type { BlackFillMaterial } from '../blackAreaFillMaterials';
import type { Vec2 } from '../pinOutlineGeometry';
import { evaluatePlacementWithMasks } from './evaluationAndRaster';
import {
  MAX_SOLVER_SCALE,
  MIN_SOLVER_SCALE,
  UNIFIED_CONFIG,
  type FillGrid,
  type FrontierAnchor,
  type PlacedCandidate,
  type PlacementPose
} from './types';

export function collectFrontierAnchors(
  grid: FillGrid,
  maxAnchors: number,
  tailMode = false,
  rng?: () => number
): FrontierAnchor[] {
  const { width, height, maskUncovered, maskSafe, distToOutside, originX, originY, step } = grid;
  const frontierIndices: number[] = [];

  for (let gy = 1; gy < height - 1; gy += 1) {
    const row = gy * width;
    for (let gx = 1; gx < width - 1; gx += 1) {
      const idx = row + gx;
      if (maskUncovered[idx] === 0) continue;
      if (
        maskSafe[idx - 1] ||
        maskSafe[idx + 1] ||
        maskSafe[idx - width] ||
        maskSafe[idx + width] ||
        maskSafe[idx - width - 1] ||
        maskSafe[idx - width + 1] ||
        maskSafe[idx + width - 1] ||
        maskSafe[idx + width + 1]
      ) {
        frontierIndices.push(idx);
      }
    }
  }

  if (!frontierIndices.length) return [];

  const picked: number[] = [];
  let bestStart = frontierIndices[0];
  if (rng) {
    bestStart = frontierIndices[Math.floor(rng() * frontierIndices.length)];
  } else if (tailMode) {
    let minClearance = Infinity;
    for (const idx of frontierIndices) {
      if (distToOutside[idx] < minClearance) {
        minClearance = distToOutside[idx];
        bestStart = idx;
      }
    }
  } else {
    let bestStartClearance = -1;
    for (const idx of frontierIndices) {
      if (distToOutside[idx] > bestStartClearance) {
        bestStartClearance = distToOutside[idx];
        bestStart = idx;
      }
    }
  }
  picked.push(bestStart);

  const minDistSq = new Float32Array(frontierIndices.length);
  minDistSq.fill(Infinity);

  while (picked.length < maxAnchors && picked.length < frontierIndices.length) {
    const lastIdx = picked[picked.length - 1];
    const lastX = lastIdx % width;
    const lastY = (lastIdx / width) | 0;
    let farthestPos = -1;
    let farthestScore = -1;

    for (let i = 0; i < frontierIndices.length; i += 1) {
      const idx = frontierIndices[i];
      const gx = idx % width;
      const gy = (idx / width) | 0;
      const dSq = (gx - lastX) * (gx - lastX) + (gy - lastY) * (gy - lastY);
      if (dSq < minDistSq[i]) minDistSq[i] = dSq;
      if (minDistSq[i] > farthestScore) {
        farthestScore = minDistSq[i];
        farthestPos = i;
      }
    }

    if (farthestPos < 0 || farthestScore <= 0) break;
    picked.push(frontierIndices[farthestPos]);
  }

  const anchors: FrontierAnchor[] = [];
  const sampleRadius = Math.max(4, Math.round(4 / step));
  for (const idx of picked) {
    const gx = idx % width;
    const gy = (idx / width) | 0;
    let sx = 0;
    let sy = 0;
    let sc = 0;
    let ux = 0;
    let uy = 0;
    let uc = 0;

    const y0 = Math.max(0, gy - sampleRadius);
    const y1 = Math.min(height - 1, gy + sampleRadius);
    const x0 = Math.max(0, gx - sampleRadius);
    const x1 = Math.min(width - 1, gx + sampleRadius);
    for (let ny = y0; ny <= y1; ny += 1) {
      const r = ny * width;
      for (let nx = x0; nx <= x1; nx += 1) {
        const ci = r + nx;
        if (maskSafe[ci]) {
          sx += nx;
          sy += ny;
          sc += 1;
        } else if (maskUncovered[ci]) {
          ux += nx;
          uy += ny;
          uc += 1;
        }
      }
    }

    let dirX = 1;
    let dirY = 0;
    if (sc > 0 && uc > 0) {
      const vx = ux / uc - sx / sc;
      const vy = uy / uc - sy / sc;
      const len = Math.hypot(vx, vy);
      if (len > 1e-4) {
        dirX = vx / len;
        dirY = vy / len;
      }
    }

    anchors.push({
      x: originX + (gx + 0.5) * step,
      y: originY + (gy + 0.5) * step,
      nx: dirX,
      ny: dirY,
      clearance: Math.max(step, distToOutside[idx])
    });
  }

  return anchors;
}

export function makePoseForAnchor(
  material: BlackFillMaterial,
  anchor: FrontierAnchor,
  flipX: 1 | -1,
  angleOffsetRad: number,
  scaleXMag: number,
  scaleYMag: number,
  shiftAlongNormal: number
): PlacementPose {
  const sx = flipX * scaleXMag;
  const sy = scaleYMag;
  const vLocalX = material.sepDirX * sx;
  const vLocalY = material.sepDirY * sy;
  const baseAngle = Math.atan2(anchor.ny, anchor.nx) - Math.atan2(vLocalY, vLocalX);
  const rotationRad = baseAngle + angleOffsetRad;
  const cos = Math.cos(rotationRad);
  const sin = Math.sin(rotationRad);

  const tx = -anchor.ny;
  const ty = anchor.nx;

  let maxNbProjN = -Infinity;
  let sumNbProjT = 0;
  const nbHull = material.nonBlackHull;
  if (nbHull.length > 0) {
    for (let i = 0; i < nbHull.length; i += 1) {
      const p = nbHull[i];
      const rx = cos * (p.x * sx) - sin * (p.y * sy);
      const ry = sin * (p.x * sx) + cos * (p.y * sy);
      const projN = rx * anchor.nx + ry * anchor.ny;
      if (projN > maxNbProjN) maxNbProjN = projN;
      sumNbProjT += rx * tx + ry * ty;
    }
    const meanNbProjT = sumNbProjT / nbHull.length;
    const offsetN = shiftAlongNormal - maxNbProjN;
    const offsetT = -meanNbProjT;
    return {
      x: anchor.x + anchor.nx * offsetN + tx * offsetT,
      y: anchor.y + anchor.ny * offsetN + ty * offsetT,
      scaleX: sx,
      scaleY: sy,
      rotationRad
    };
  }

  const bcx = cos * (material.blackCentroidX * sx) - sin * (material.blackCentroidY * sy);
  const bcy = sin * (material.blackCentroidX * sx) + cos * (material.blackCentroidY * sy);
  return {
    x: anchor.x + anchor.nx * shiftAlongNormal - bcx,
    y: anchor.y + anchor.ny * shiftAlongNormal - bcy,
    scaleX: sx,
    scaleY: sy,
    rotationRad
  };
}

export function refineCandidateWithMasks(
  candidate: PlacedCandidate,
  grid: FillGrid,
  safeMask: Uint8Array,
  scoreMask: Uint8Array,
  positionRange: number
): PlacedCandidate {
  const { material } = candidate;
  let bestPose = { ...candidate.pose };
  let bestScore = candidate.newBlack;

  const tryPose = (pose: PlacementPose): boolean => {
    const score = evaluatePlacementWithMasks(
      material,
      pose,
      grid,
      safeMask,
      scoreMask,
      positionRange,
      bestScore,
      true
    );
    if (score > bestScore) {
      bestScore = score;
      bestPose = pose;
      return true;
    }
    return false;
  };

  const scaleMults = [1.75, 1.38, 1.18, 1.08, 1.03];
  const posSteps = [
    Math.max(grid.step * 4, 4.0),
    Math.max(grid.step * 2, 1.5),
    grid.step
  ];
  const rotSteps = [(12 * Math.PI) / 180, (5 * Math.PI) / 180, (2 * Math.PI) / 180];
  const dirs: readonly [number, number][] = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707]
  ];

  for (let pass = 0; pass < 3; pass += 1) {
    const dp = posSteps[pass];
    const dr = rotSteps[pass];

    for (const mult of scaleMults) {
      const sxSign = bestPose.scaleX >= 0 ? 1 : -1;
      const sxMag = Math.abs(bestPose.scaleX);
      const syMag = Math.abs(bestPose.scaleY);

      if (tryPose({ ...bestPose, scaleX: sxSign * sxMag * mult, scaleY: syMag * mult })) {
        continue;
      }
      tryPose({ ...bestPose, scaleX: sxSign * sxMag * mult });
      tryPose({ ...bestPose, scaleY: syMag * mult });
    }

    for (const [dx, dy] of dirs) {
      tryPose({ ...bestPose, x: bestPose.x + dx * dp, y: bestPose.y + dy * dp });
    }

    tryPose({ ...bestPose, rotationRad: bestPose.rotationRad + dr });
    tryPose({ ...bestPose, rotationRad: bestPose.rotationRad - dr });

    const grow = pass === 0 ? 1.15 : pass === 1 ? 1.07 : 1.03;
    const sxSign = bestPose.scaleX >= 0 ? 1 : -1;
    tryPose({
      ...bestPose,
      scaleX: sxSign * Math.abs(bestPose.scaleX) * grow,
      scaleY: Math.abs(bestPose.scaleY) * grow
    });
    tryPose({ ...bestPose, scaleX: sxSign * Math.abs(bestPose.scaleX) * grow });
    tryPose({ ...bestPose, scaleY: Math.abs(bestPose.scaleY) * grow });
  }

  return { material, pose: bestPose, newBlack: bestScore };
}

export interface WavefrontSearchOptions {
  angleOffsets?: readonly number[];
  aspectSeeds?: readonly number[];
  dominantEdgeAngles?: readonly number[];
  scoreMask?: Uint8Array;
  blockTilingBoost?: boolean;
}

export function extractDominantEdgeAngles(poly: readonly Vec2[], maxAngles = 4): number[] {
  const n = poly.length;
  const edges: Array<{ angle: number; len: number }> = [];
  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 2) continue;
    let angle = Math.atan2(dy, dx) % Math.PI;
    if (angle < 0) angle += Math.PI;
    edges.push({ angle, len });
  }
  edges.sort((x, y) => y.len - x.len);
  const picked: number[] = [];
  for (const e of edges) {
    if (picked.length >= maxAngles) break;
    const dup = picked.some((prev) => {
      const diff = Math.abs(prev - e.angle);
      return Math.min(diff, Math.PI - diff) < 0.22;
    });
    if (!dup) picked.push(e.angle);
  }
  return picked;
}

/**
 * Aligns a decoration's outer opaqueHull flush `wallMargin` world pixels inside a blue wall
 * along `(outwardX, outwardY)` while centering its black body on `anchor` along the edge tangent.
 */
export function makeFlushWallPose(
  material: BlackFillMaterial,
  anchor: FrontierAnchor,
  outwardX: number,
  outwardY: number,
  distToWall: number,
  flipX: 1 | -1,
  angleOffsetRad: number,
  scaleXMag: number,
  scaleYMag: number,
  wallMargin: number
): PlacementPose {
  const sx = flipX * scaleXMag;
  const sy = scaleYMag;
  const wallAngle = Math.atan2(outwardY, outwardX);
  const refDirX = material.sepLength >= 1.5 ? material.sepDirX : material.blackTipDirX;
  const refDirY = material.sepLength >= 1.5 ? material.sepDirY : material.blackTipDirY;
  const baseAngle = wallAngle - Math.atan2(refDirY * sy, refDirX * sx);
  const rotationRad = baseAngle + angleOffsetRad;
  const cos = Math.cos(rotationRad);
  const sin = Math.sin(rotationRad);
  const tx = -outwardY;
  const ty = outwardX;

  let maxOpaqueProjN = -Infinity;
  const oHull = material.opaqueHull;
  for (let i = 0; i < oHull.length; i += 1) {
    const p = oHull[i];
    const rx = cos * (p.x * sx) - sin * (p.y * sy);
    const ry = sin * (p.x * sx) + cos * (p.y * sy);
    const projN = rx * outwardX + ry * outwardY;
    if (projN > maxOpaqueProjN) maxOpaqueProjN = projN;
  }
  if (!Number.isFinite(maxOpaqueProjN)) maxOpaqueProjN = 0;

  const refPtX = material.sepLength >= 1.5 ? material.blackCentroidX : material.blackTipX;
  const refPtY = material.sepLength >= 1.5 ? material.blackCentroidY : material.blackTipY;
  const bcx = cos * (refPtX * sx) - sin * (refPtY * sy);
  const bcy = sin * (refPtX * sx) + cos * (refPtY * sy);
  const blackProjT = bcx * tx + bcy * ty;

  const offsetN = (distToWall - wallMargin) - maxOpaqueProjN;
  const offsetT = -blackProjT;

  return {
    x: anchor.x + outwardX * offsetN + tx * offsetT,
    y: anchor.y + outwardY * offsetN + ty * offsetT,
    scaleX: sx,
    scaleY: sy,
    rotationRad
  };
}

export function findBestWavefrontPlacement(
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number,
  tailMode: boolean,
  rng?: () => number,
  searchOpts?: WavefrontSearchOptions
): PlacedCandidate | null {
  const anchors = collectFrontierAnchors(
    grid,
    UNIFIED_CONFIG.candidateSeeds,
    tailMode,
    rng
  );
  if (!anchors.length) return null;

  const topSeeds: PlacedCandidate[] = [];
  const insertSeed = (cand: PlacedCandidate) => {
    if (cand.newBlack <= 0) return;
    if (topSeeds.length < UNIFIED_CONFIG.refineTopK) {
      topSeeds.push(cand);
      topSeeds.sort((a, b) => b.newBlack - a.newBlack);
    } else if (cand.newBlack > topSeeds[topSeeds.length - 1].newBlack) {
      topSeeds[topSeeds.length - 1] = cand;
      topSeeds.sort((a, b) => b.newBlack - a.newBlack);
    }
  };

  const safeRadius = Math.max(grid.step * 2, Math.sqrt(grid.safePixels / Math.PI) * grid.step);
  const safeSpan = safeRadius * 2.1;
  const tuckNear = Math.max(grid.step, 1.0);
  const tuckMid = Math.max(grid.step * 2.5, 3.0);
  const tuckDeep = Math.max(grid.step * 5.0, 6.0);

  const angleJitter = rng ? (rng() - 0.5) * 0.35 : 0;
  const angleOffsets = searchOpts?.angleOffsets ?? UNIFIED_CONFIG.angleOffsets;
  const aspectSeeds = searchOpts?.aspectSeeds ?? (
    tailMode
      ? ([1.0, 2.2, 0.45] as const)
      : ([1.0, 1.75, 0.57] as const)
  );
  const scoreMask = searchOpts?.scoreMask ?? grid.maskUncovered;
  const blockTilingBoost = Boolean(searchOpts?.blockTilingBoost);

  const matOrder = rng
    ? materials.slice().sort(() => rng() - 0.5)
    : materials;

  for (const anchor of anchors) {
    const clearanceSpan = Math.max(grid.step * 2, anchor.clearance * 2.2);
    for (const material of matOrder) {
      const matSpan = Math.max(4, material.opaqueRadius * 2);
      const safeScale = clamp(safeSpan / matSpan, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
      const clearanceScale = clamp(clearanceSpan / matSpan, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
      const rawScales = tailMode
        ? [
            clamp(clearanceScale * 1.2, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
            clamp(clearanceScale * 0.65, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
            clamp(clearanceScale * 0.35, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
            clamp(safeScale * 0.5, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
            clamp(safeScale * 0.18, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
            clamp(MIN_SOLVER_SCALE * 2, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE)
          ]
        : blockTilingBoost
          ? [
              clamp(clearanceScale * 1.55, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 1.6, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.95, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.5, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.24, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE)
            ]
          : [
              clamp(clearanceScale * 1.4, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(clearanceScale * 0.85, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 1.25, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.72, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.4, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
              clamp(safeScale * 0.22, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE)
            ];

      const scaleFactors: number[] = [];
      for (const s of rawScales) {
        if (!scaleFactors.some((prev) => Math.abs(prev - s) / Math.max(prev, s) < 0.15)) {
          scaleFactors.push(s);
        }
      }

      for (const flipX of [1, -1] as const) {
        for (const baseOffset of angleOffsets) {
          const angleOffset = baseOffset + angleJitter;
          for (const sBase of scaleFactors) {
            if (sBase < MIN_SOLVER_SCALE) continue;
            for (const aspect of aspectSeeds) {
              const sxMag = clamp(sBase * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              const syMag = clamp(sBase / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);

              const minToBeat = topSeeds.length >= UNIFIED_CONFIG.refineTopK
                ? topSeeds[topSeeds.length - 1].newBlack
                : 0;

              const pose0 = makePoseForAnchor(material, anchor, flipX, angleOffset, sxMag, syMag, -tuckNear);
              const score0 = evaluatePlacementWithMasks(
                material,
                pose0,
                grid,
                grid.maskSafe,
                scoreMask,
                positionRange,
                minToBeat,
                true
              );
              if (score0 > 0) {
                insertSeed({ material, pose: pose0, newBlack: score0 });
                continue;
              }
              const pose1 = makePoseForAnchor(material, anchor, flipX, angleOffset, sxMag, syMag, -tuckMid);
              const score1 = evaluatePlacementWithMasks(
                material,
                pose1,
                grid,
                grid.maskSafe,
                scoreMask,
                positionRange,
                minToBeat,
                true
              );
              if (score1 > 0) {
                insertSeed({ material, pose: pose1, newBlack: score1 });
                continue;
              }
              if (score0 === 0 || score1 === 0) continue;
              const pose2 = makePoseForAnchor(material, anchor, flipX, angleOffset, sxMag, syMag, -tuckDeep);
              const score2 = evaluatePlacementWithMasks(
                material,
                pose2,
                grid,
                grid.maskSafe,
                scoreMask,
                positionRange,
                minToBeat,
                true
              );
              if (score2 > 0) {
                insertSeed({ material, pose: pose2, newBlack: score2 });
              }
            }
          }
        }
      }
    }
  }

  if (!topSeeds.length) return null;

  let winner: PlacedCandidate | null = null;
  for (const seed of topSeeds) {
    const refined = refineCandidateWithMasks(seed, grid, grid.maskSafe, scoreMask, positionRange);
    if (!winner || refined.newBlack > winner.newBlack) {
      winner = refined;
    }
  }

  return winner && winner.newBlack > 0 ? winner : null;
}

export interface NearestEdgeCornerInfo {
  tx: number;
  ty: number;
  enx: number;
  eny: number;
  distToEdge: number;
  hasCorner: boolean;
  bx: number;
  by: number;
}

export function findNearestPolygonEdgeAndCorner(
  wx: number,
  wy: number,
  poly: readonly Vec2[]
): NearestEdgeCornerInfo {
  const n = poly.length;
  let bestDistSq = Infinity;
  let bestTx = 1;
  let bestTy = 0;
  let bestEnx = 0;
  let bestEny = 1;

  let closestVertexIdx = -1;
  let closestVertexDistSq = Infinity;

  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];

    const vdx = wx - a.x;
    const vdy = wy - a.y;
    const vDistSq = vdx * vdx + vdy * vdy;
    if (vDistSq < closestVertexDistSq) {
      closestVertexDistSq = vDistSq;
      closestVertexIdx = i;
    }

    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const eLenSq = ex * ex + ey * ey;
    if (eLenSq <= 1e-12) continue;

    const tProj = clamp(((wx - a.x) * ex + (wy - a.y) * ey) / eLenSq, 0, 1);
    const px = a.x + ex * tProj;
    const py = a.y + ey * tProj;
    const dx = wx - px;
    const dy = wy - py;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      const eLen = Math.sqrt(eLenSq);
      bestTx = ex / eLen;
      bestTy = ey / eLen;
      const d = Math.sqrt(dSq);
      if (d > 1e-5) {
        bestEnx = dx / d;
        bestEny = dy / d;
      } else {
        bestEnx = -bestTy;
        bestEny = bestTx;
      }
    }
  }

  let hasCorner = false;
  let bx = bestEnx;
  let by = bestEny;

  if (closestVertexIdx >= 0 && closestVertexDistSq <= 14 * 14 && n >= 3) {
    const prev = poly[(closestVertexIdx - 1 + n) % n];
    const curr = poly[closestVertexIdx];
    const next = poly[(closestVertexIdx + 1) % n];

    const e1x = prev.x - curr.x;
    const e1y = prev.y - curr.y;
    const e2x = next.x - curr.x;
    const e2y = next.y - curr.y;
    const l1 = Math.hypot(e1x, e1y);
    const l2 = Math.hypot(e2x, e2y);
    if (l1 > 1e-5 && l2 > 1e-5) {
      const sumX = e1x / l1 + e2x / l2;
      const sumY = e1y / l1 + e2y / l2;
      const sumLen = Math.hypot(sumX, sumY);
      if (sumLen > 1e-4) {
        bx = sumX / sumLen;
        by = sumY / sumLen;
        // Orient bisector toward the interior query point (wx, wy).
        if (bx * (wx - curr.x) + by * (wy - curr.y) < 0) {
          bx = -bx;
          by = -by;
        }
        hasCorner = true;
      }
    }
  }

  return {
    tx: bestTx,
    ty: bestTy,
    enx: bestEnx,
    eny: bestEny,
    distToEdge: Math.sqrt(bestDistSq),
    hasCorner,
    bx,
    by
  };
}

export function refineMicroCandidateWithMasks(
  candidate: PlacedCandidate,
  grid: FillGrid,
  safeMask: Uint8Array,
  scoreMask: Uint8Array,
  positionRange: number,
  blackTransmittance?: Float32Array
): PlacedCandidate {
  const { material } = candidate;
  let bestPose = { ...candidate.pose };
  let bestScore = candidate.newBlack;

  const tryPose = (pose: PlacementPose): boolean => {
    const score = evaluatePlacementWithMasks(
      material,
      pose,
      grid,
      safeMask,
      scoreMask,
      positionRange,
      bestScore,
      true,
      blackTransmittance
    );
    if (score > bestScore) {
      bestScore = score;
      bestPose = pose;
      return true;
    }
    return false;
  };

  const scaleMults = [1.35, 1.15, 1.05, 0.88];
  const posSteps = [Math.max(grid.step, 1.0), 0.3, 0.08];
  const rotSteps = [(6 * Math.PI) / 180, (2 * Math.PI) / 180, (0.5 * Math.PI) / 180];
  const dirs: readonly [number, number][] = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707]
  ];

  for (let pass = 0; pass < 3; pass += 1) {
    const dp = posSteps[pass];
    const dr = rotSteps[pass];

    for (const [dx, dy] of dirs) {
      tryPose({ ...bestPose, x: bestPose.x + dx * dp, y: bestPose.y + dy * dp });
    }

    tryPose({ ...bestPose, rotationRad: bestPose.rotationRad + dr });
    tryPose({ ...bestPose, rotationRad: bestPose.rotationRad - dr });

    for (const mult of scaleMults) {
      const sxSign = bestPose.scaleX >= 0 ? 1 : -1;
      const sxMag = Math.abs(bestPose.scaleX);
      const syMag = Math.abs(bestPose.scaleY);
      if (tryPose({ ...bestPose, scaleX: sxSign * sxMag * mult, scaleY: syMag * mult })) {
        continue;
      }
      tryPose({ ...bestPose, scaleX: sxSign * sxMag * mult });
      tryPose({ ...bestPose, scaleY: syMag * mult });
    }
  }

  return { material, pose: bestPose, newBlack: bestScore };
}
