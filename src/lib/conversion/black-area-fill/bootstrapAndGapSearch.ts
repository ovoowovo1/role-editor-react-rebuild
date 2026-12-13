import { clamp } from '../../math';
import type { BlackFillMaterial } from '../blackAreaFillMaterials';
import { pointInPolygon } from '../pinOutlineGeometry';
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
  collectFrontierAnchors,
  findNearestPolygonEdgeAndCorner,
  makeFlushWallPose,
  makePoseForAnchor,
  refineCandidateWithMasks,
  refineMicroCandidateWithMasks
} from './wavefrontSearch';

export interface SafeRidgeSeed {
  x: number;
  y: number;
  rSafe: number;
  nx: number;
  ny: number;
}

export function computeSafeInteriorInfo(grid: FillGrid): { seeds: SafeRidgeSeed[]; pcaAngle: number } {
  const { width, height, maskSafe, maskUncovered, originX, originY, step } = grid;
  const total = width * height;
  const INF = 1e6;
  const distToNonSafe = new Float32Array(total);
  const diagStep = step * Math.SQRT2;

  let sumX = 0;
  let sumY = 0;
  let safeCount = 0;
  for (let gy = 0; gy < height; gy += 1) {
    const row = gy * width;
    for (let gx = 0; gx < width; gx += 1) {
      const idx = row + gx;
      if (maskSafe[idx] === 1 && gx > 0 && gx + 1 < width && gy > 0 && gy + 1 < height) {
        distToNonSafe[idx] = INF;
        sumX += gx;
        sumY += gy;
        safeCount += 1;
      } else {
        distToNonSafe[idx] = 0;
      }
    }
  }
  if (safeCount === 0) return { seeds: [], pcaAngle: 0 };

  const meanX = sumX / safeCount;
  const meanY = sumY / safeCount;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;

  for (let gy = 1; gy < height - 1; gy += 1) {
    const row = gy * width;
    for (let gx = 1; gx < width - 1; gx += 1) {
      const idx = row + gx;
      let d = distToNonSafe[idx];
      if (d === 0) continue;
      const dx = gx - meanX;
      const dy = gy - meanY;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
      d = Math.min(d, distToNonSafe[idx - 1] + step);
      d = Math.min(d, distToNonSafe[idx - width] + step);
      d = Math.min(d, distToNonSafe[idx - width - 1] + diagStep);
      d = Math.min(d, distToNonSafe[idx - width + 1] + diagStep);
      distToNonSafe[idx] = d;
    }
  }

  let maxRSafe = 0;
  let maxRIdx = -1;
  for (let gy = height - 2; gy >= 1; gy -= 1) {
    const row = gy * width;
    for (let gx = width - 2; gx >= 1; gx -= 1) {
      const idx = row + gx;
      let d = distToNonSafe[idx];
      if (d === 0) continue;
      d = Math.min(d, distToNonSafe[idx + 1] + step);
      d = Math.min(d, distToNonSafe[idx + width] + step);
      d = Math.min(d, distToNonSafe[idx + width - 1] + diagStep);
      d = Math.min(d, distToNonSafe[idx + width + 1] + diagStep);
      distToNonSafe[idx] = d;
      if (d > maxRSafe) {
        maxRSafe = d;
        maxRIdx = idx;
      }
    }
  }

  if (maxRIdx < 0 || maxRSafe <= 0) return { seeds: [], pcaAngle: 0 };

  const pcaAngle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const minThreshold = Math.max(step * 0.5, maxRSafe * 0.45);
  const ridgeIndices: number[] = [];
  const uncoveredIndices: number[] = [];

  for (let gy = 1; gy < height - 1; gy += 1) {
    const row = gy * width;
    for (let gx = 1; gx < width - 1; gx += 1) {
      const idx = row + gx;
      if (distToNonSafe[idx] >= minThreshold) {
        ridgeIndices.push(idx);
      } else if (maskUncovered[idx] === 1) {
        uncoveredIndices.push(idx);
      }
    }
  }
  if (!ridgeIndices.length || !uncoveredIndices.length) return { seeds: [], pcaAngle };

  // Farthest-point sample up to 4 well-spaced ridge seeds starting at the widest interior point.
  const picked: number[] = [maxRIdx];
  const minDistSq = new Float32Array(ridgeIndices.length);
  minDistSq.fill(Infinity);
  const maxSeeds = 4;

  while (picked.length < maxSeeds && picked.length < ridgeIndices.length) {
    const last = picked[picked.length - 1];
    const lx = last % width;
    const ly = (last / width) | 0;
    let farPos = -1;
    let farScore = -1;
    for (let i = 0; i < ridgeIndices.length; i += 1) {
      const idx = ridgeIndices[i];
      const gx = idx % width;
      const gy = (idx / width) | 0;
      const dSq = (gx - lx) * (gx - lx) + (gy - ly) * (gy - ly);
      if (dSq < minDistSq[i]) minDistSq[i] = dSq;
      if (minDistSq[i] > farScore) {
        farScore = minDistSq[i];
        farPos = i;
      }
    }
    if (farPos < 0 || farScore <= 0) break;
    picked.push(ridgeIndices[farPos]);
  }

  const uncStride = Math.max(1, Math.floor(uncoveredIndices.length / 400));
  const seeds: SafeRidgeSeed[] = [];
  for (const idx of picked) {
    const gx = idx % width;
    const gy = (idx / width) | 0;
    let bestUncDistSq = Infinity;
    let bestUx = gx + 1;
    let bestUy = gy;
    for (let i = 0; i < uncoveredIndices.length; i += uncStride) {
      const uIdx = uncoveredIndices[i];
      const ux = uIdx % width;
      const uy = (uIdx / width) | 0;
      const dSq = (ux - gx) * (ux - gx) + (uy - gy) * (uy - gy);
      if (dSq < bestUncDistSq) {
        bestUncDistSq = dSq;
        bestUx = ux;
        bestUy = uy;
      }
    }
    const vx = bestUx - gx;
    const vy = bestUy - gy;
    const vLen = Math.hypot(vx, vy) || 1;
    seeds.push({
      x: originX + (gx + 0.5) * step,
      y: originY + (gy + 0.5) * step,
      rSafe: Math.max(step, distToNonSafe[idx]),
      nx: vx / vLen,
      ny: vy / vLen
    });
  }

  return { seeds, pcaAngle };
}

export function makeSafeCenteredPose(
  material: BlackFillMaterial,
  cx: number,
  cy: number,
  baseAngle: number,
  flipX: 1 | -1,
  angleOffsetRad: number,
  scaleXMag: number,
  scaleYMag: number
): PlacementPose {
  const sx = flipX * scaleXMag;
  const sy = scaleYMag;
  const rotationRad = baseAngle + angleOffsetRad;
  const cos = Math.cos(rotationRad);
  const sin = Math.sin(rotationRad);
  const rnbx = cos * (material.nonBlackCentroidX * sx) - sin * (material.nonBlackCentroidY * sy);
  const rnby = sin * (material.nonBlackCentroidX * sx) + cos * (material.nonBlackCentroidY * sy);
  return {
    x: cx - rnbx,
    y: cy - rnby,
    scaleX: sx,
    scaleY: sy,
    rotationRad
  };
}

/**
 * Safe-Interior PCA Ridge Bootstrap:
 * Centers each candidate's `nonBlackCentroid` along the widest interior ridge of `maskSafe`,
 * aligned with `maskSafe`'s PCA principal axis and direction toward `maskUncovered`, with
 * scales dynamically derived from the actual inscribed radius `rSafe` and continuously refined.
 */
export function findSafeBootstrapPlacement(
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number
): PlacedCandidate | null {
  const { seeds, pcaAngle } = computeSafeInteriorInfo(grid);
  if (!seeds.length) return null;

  const compactScore = (m: BlackFillMaterial): number => {
    const nbW = Math.max(1, m.nonBlackBox.maxX - m.nonBlackBox.minX);
    const nbH = Math.max(1, m.nonBlackBox.maxY - m.nonBlackBox.minY);
    const nbMin = Math.min(nbW, nbH);
    const blackSpan = Math.max(
      1,
      Math.max(m.blackBox.maxX - m.blackBox.minX, m.blackBox.maxY - m.blackBox.minY)
    );
    return m.blackRatio * (blackSpan / nbMin);
  };
  const ranked = materials.slice().sort((a, b) => compactScore(b) - compactScore(a));
  const poolLimit = Math.min(ranked.length, 5);
  const angleOffsets = [0, Math.PI * 0.5, -Math.PI * 0.5, Math.PI] as const;
  const aspects = [1.0, 2.4, 0.42, 4.0, 0.25] as const;

  const searchWithMode = (transmittance?: Float32Array): PlacedCandidate | null => {
    const topSeeds: PlacedCandidate[] = [];
    const insertSeed = (cand: PlacedCandidate) => {
      if (cand.newBlack <= 0) return;
      if (topSeeds.length < 3) {
        topSeeds.push(cand);
        topSeeds.sort((a, b) => b.newBlack - a.newBlack);
      } else if (cand.newBlack > topSeeds[topSeeds.length - 1].newBlack) {
        topSeeds[topSeeds.length - 1] = cand;
        topSeeds.sort((a, b) => b.newBlack - a.newBlack);
      }
    };

    for (const seed of seeds) {
      const dirAngle = Math.atan2(seed.ny, seed.nx);
      const angleDiff = Math.abs((((pcaAngle - dirAngle) % Math.PI) + Math.PI) % Math.PI);
      const baseAngles = Math.min(angleDiff, Math.PI - angleDiff) < 0.18
        ? [pcaAngle]
        : [pcaAngle, dirAngle];
      const shifts = [0, seed.rSafe * 0.45] as const;

      for (let m = 0; m < poolLimit; m += 1) {
        const material = ranked[m];
        const nbW = Math.max(2, material.nonBlackBox.maxX - material.nonBlackBox.minX);
        const nbH = Math.max(2, material.nonBlackBox.maxY - material.nonBlackBox.minY);
        const nbMinHalf = Math.min(nbW, nbH) * 0.5;
        const nbMaxHalf = Math.max(nbW, nbH) * 0.5;
        const rawScales = [
          clamp((seed.rSafe / nbMinHalf) * 1.15, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
          clamp((seed.rSafe / nbMinHalf) * 0.72, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE),
          clamp((seed.rSafe / nbMaxHalf) * 0.85, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE)
        ];
        const scaleFactors: number[] = [];
        for (const s of rawScales) {
          if (!scaleFactors.some((prev) => Math.abs(prev - s) / Math.max(prev, s) < 0.15)) {
            scaleFactors.push(s);
          }
        }

        for (const baseAngle of baseAngles) {
          for (const flipX of [1, -1] as const) {
            for (const angleOffset of angleOffsets) {
              for (const sBase of scaleFactors) {
                for (const aspect of aspects) {
                  const sxMag = clamp(sBase * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
                  const syMag = clamp(sBase / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
                  const minToBeat = topSeeds.length >= 3 ? topSeeds[topSeeds.length - 1].newBlack : 0;

                  for (const shift of shifts) {
                    const pose = makeSafeCenteredPose(
                      material,
                      seed.x + seed.nx * shift,
                      seed.y + seed.ny * shift,
                      baseAngle,
                      flipX,
                      angleOffset,
                      sxMag,
                      syMag
                    );
                    const score = evaluatePlacementWithMasks(
                      material,
                      pose,
                      grid,
                      grid.maskSafe,
                      grid.maskUncovered,
                      positionRange,
                      minToBeat,
                      true,
                      transmittance
                    );
                    if (score > 0) {
                      insertSeed({ material, pose, newBlack: score });
                      break;
                    }
                  }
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
      const refined = transmittance
        ? refineMicroCandidateWithMasks(seed, grid, grid.maskSafe, grid.maskUncovered, positionRange, transmittance)
        : refineCandidateWithMasks(seed, grid, grid.maskSafe, grid.maskUncovered, positionRange);
      if (!winner || refined.newBlack > winner.newBlack) {
        winner = refined;
      }
    }
    return winner && winner.newBlack > 0 ? winner : null;
  };

  return searchWithMode(undefined) ?? searchWithMode(grid.blackTransmittance);
}

/**
 * Stage 1B Edge-Tangent & Acute-Corner Precision Finishing Pass:
 * Uses `makeFlushWallPose` to align `opaqueHull` flush inside the blue wall while
 * centering `blackCentroid` on uncovered border/corner cells, sweeping long walls in
 * 1-2 stretched layers and sealing acute vertices down to `0.008` scale.
 */
export function findBestEdgeCornerPlacement(
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number
): PlacedCandidate | null {
  let anchors = collectFrontierAnchors(grid, 8, false);
  if (!anchors.length) {
    const { width, height, maskUncovered, maskSafe, distToOutside, originX, originY, step } = grid;
    const fallback: FrontierAnchor[] = [];
    for (let gy = 2; gy < height - 2 && fallback.length < 6; gy += 1) {
      const row = gy * width;
      for (let gx = 2; gx < width - 2 && fallback.length < 6; gx += 1) {
        const idx = row + gx;
        if (maskUncovered[idx] === 0) continue;
        let nearSafe = false;
        for (let dy = -2; dy <= 2 && !nearSafe; dy += 1) {
          const r = (gy + dy) * width;
          for (let dx = -2; dx <= 2; dx += 1) {
            if (maskSafe[r + gx + dx] === 1) {
              nearSafe = true;
              break;
            }
          }
        }
        if (nearSafe) {
          fallback.push({
            x: originX + (gx + 0.5) * step,
            y: originY + (gy + 0.5) * step,
            nx: 1,
            ny: 0,
            clearance: Math.max(step * 0.5, distToOutside[idx])
          });
        }
      }
    }
    anchors = fallback;
  }
  if (!anchors.length) return null;

  const topSeeds: PlacedCandidate[] = [];
  const insertSeed = (cand: PlacedCandidate) => {
    if (cand.newBlack <= 0) return;
    if (topSeeds.length < 3) {
      topSeeds.push(cand);
      topSeeds.sort((a, b) => b.newBlack - a.newBlack);
    } else if (cand.newBlack > topSeeds[topSeeds.length - 1].newBlack) {
      topSeeds[topSeeds.length - 1] = cand;
      topSeeds.sort((a, b) => b.newBlack - a.newBlack);
    }
  };

  const poolLimit = Math.min(materials.length, 4);
  const angleOffsets = [0, Math.PI * 0.5, -Math.PI * 0.5, Math.PI] as const;
  const rawBaseScales = [2.2, 1.1, 0.5, 0.2, 0.08];
  const aspects = [1.0, 3.2, 0.31] as const;
  const wallMargins = [0.04] as const;

  for (const anchor of anchors) {
    const edge = findNearestPolygonEdgeAndCorner(anchor.x, anchor.y, grid.targetPoly);
    const directions: Array<{ nx: number; ny: number; dist: number }> = [
      { nx: -edge.enx, ny: -edge.eny, dist: edge.distToEdge }
    ];
    if (edge.hasCorner) {
      directions.push({ nx: -edge.bx, ny: -edge.by, dist: edge.distToEdge });
    }

    for (let m = 0; m < poolLimit; m += 1) {
      const material = materials[m];
      for (const dir of directions) {
        for (const flipX of [1, -1] as const) {
          for (const angleOffset of angleOffsets) {
            for (const sRaw of rawBaseScales) {
              const sBase = clamp(sRaw, MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              for (const aspect of aspects) {
                const sxMag = clamp(sBase * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
                const syMag = clamp(sBase / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
                const minToBeat = topSeeds.length >= 3 ? topSeeds[topSeeds.length - 1].newBlack : 0;

                for (const margin of wallMargins) {
                  const pose = makeFlushWallPose(
                    material,
                    anchor,
                    dir.nx,
                    dir.ny,
                    dir.dist,
                    flipX,
                    angleOffset,
                    sxMag,
                    syMag,
                    margin
                  );
                  const score = evaluatePlacementWithMasks(
                    material,
                    pose,
                    grid,
                    grid.maskSafe,
                    grid.maskUncovered,
                    positionRange,
                    minToBeat,
                    true,
                    grid.blackTransmittance
                  );
                  if (score > 0) {
                    insertSeed({ material, pose, newBlack: score });
                    break;
                  }
                  if (score === 0) break;
                }
              }
            }
          }
        }
      }
    }
  }

  if (!topSeeds.length) return null;

  let winner: PlacedCandidate | null = null;
  for (const seed of topSeeds.slice(0, 2)) {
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

/**
 * Outside-In Step A: pre-plans flush-wall & sharp-corner outer shell candidates
 * strictly inside `targetPoly` (using `maskUnion` as temporary safeMask so they can be
 * unlocked as bottom layers once interior black covers their non-black footprints).
 */
export function buildOuterShellCandidates(
  grid: FillGrid,
  materials: readonly BlackFillMaterial[],
  positionRange: number
): PlacedCandidate[] {
  const poly = grid.targetPoly;
  const n = poly.length;
  if (n < 3) return [];

  const shellAnchors: Array<{ anchor: FrontierAnchor; nx: number; ny: number; dist: number }> = [];
  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const mx = (a.x + b.x) * 0.5;
    const my = (a.y + b.y) * 0.5;
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const len = Math.hypot(ex, ey);
    if (len < 3) continue;
    // Try inward normal candidates (pick whichever lands inside targetPoly).
    let inX = -ey / len;
    let inY = ex / len;
    if (!pointInPolygon(mx + inX * 2, my + inY * 2, poly)) {
      inX = -inX;
      inY = -inY;
    }
    const qx = mx + inX * 1.5;
    const qy = my + inY * 1.5;
    if (pointInPolygon(qx, qy, poly)) {
      shellAnchors.push({
        anchor: { x: qx, y: qy, nx: -inX, ny: -inY, clearance: 1.5 },
        nx: -inX,
        ny: -inY,
        dist: 1.5
      });
    }
  }

  // Also sample up to 6 polygon vertices for acute-corner shell candidates.
  for (let i = 0; i < n && shellAnchors.length < 14; i += 1) {
    const curr = poly[i];
    const prev = poly[(i - 1 + n) % n];
    const next = poly[(i + 1) % n];
    const e1x = prev.x - curr.x;
    const e1y = prev.y - curr.y;
    const e2x = next.x - curr.x;
    const e2y = next.y - curr.y;
    const l1 = Math.hypot(e1x, e1y);
    const l2 = Math.hypot(e2x, e2y);
    if (l1 < 2 || l2 < 2) continue;
    const bx = e1x / l1 + e2x / l2;
    const by = e1y / l1 + e2y / l2;
    const bLen = Math.hypot(bx, by);
    if (bLen < 1e-4) continue;
    let inBx = bx / bLen;
    let inBy = by / bLen;
    if (!pointInPolygon(curr.x + inBx * 2.5, curr.y + inBy * 2.5, poly)) {
      inBx = -inBx;
      inBy = -inBy;
    }
    const qx = curr.x + inBx * 2.5;
    const qy = curr.y + inBy * 2.5;
    if (pointInPolygon(qx, qy, poly)) {
      shellAnchors.push({
        anchor: { x: qx, y: qy, nx: -inBx, ny: -inBy, clearance: 2.0 },
        nx: -inBx,
        ny: -inBy,
        dist: 2.0
      });
    }
  }

  const shell: PlacedCandidate[] = [];
  const coveredShell = new Uint8Array(grid.maskTarget);
  const poolLimit = Math.min(materials.length, 6);
  const scales = [1.4, 0.75, 0.35, 0.14];
  const aspects = [1.0, 2.8, 0.36];
  const angleOffsets = [0, Math.PI * 0.5, -Math.PI * 0.5];

  for (const item of shellAnchors) {
    if (shell.length >= 12) break;
    let best: PlacedCandidate | null = null;
    for (let m = 0; m < poolLimit; m += 1) {
      const material = materials[m];
      for (const flipX of [1, -1] as const) {
        for (const angleOffset of angleOffsets) {
          for (const sBase of scales) {
            for (const aspect of aspects) {
              const sxMag = clamp(sBase * Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              const syMag = clamp(sBase / Math.sqrt(aspect), MIN_SOLVER_SCALE, MAX_SOLVER_SCALE);
              const minToBeat = best ? best.newBlack : 0;
              const pose = makeFlushWallPose(
                material,
                item.anchor,
                item.nx,
                item.ny,
                item.dist,
                flipX,
                angleOffset,
                sxMag,
                syMag,
                0.08
              );
              const score = evaluatePlacementWithMasks(
                material,
                pose,
                grid,
                grid.maskUnion,
                coveredShell,
                positionRange,
                minToBeat,
                true
              );
              if (score > minToBeat) {
                best = { material, pose, newBlack: score };
              }
            }
          }
        }
      }
    }
    if (best) {
      shell.push(best);
      paintCandidateBlackIntoMask(best.material, best.pose, grid, new Uint8Array(grid.width * grid.height), coveredShell);
    }
  }

  return shell;
}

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

  // Finish already-started border cells first; when still bootstrapping (< 85%), advance from near maskSafe.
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
    if (cand.newBlack >= 256) {
      if (topSolidSeeds.length < 3) {
        topSolidSeeds.push(cand);
        topSolidSeeds.sort((a, b) => b.newBlack - a.newBlack);
      } else if (cand.newBlack > topSolidSeeds[topSolidSeeds.length - 1].newBlack) {
        topSolidSeeds[topSolidSeeds.length - 1] = cand;
        topSolidSeeds.sort((a, b) => b.newBlack - a.newBlack);
      }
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

              // 1) Micro flush-wall placement against nearest wall/corner first.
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
                if (scoreW >= 256) continue;
              }

              // 2) Fallback: cell-centered black placement directly over (wx, wy).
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
    // Stop immediately on a strong multi-cell bar (>= 4 solid cells), otherwise inspect up to 3 solid cells.
    if (topSolidSeeds.length > 0 && topSolidSeeds[0].newBlack >= 256 * 4) break;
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
  grid: FillGrid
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
      if (maskTarget[idx] === 1 && covered[idx] === 0 && trans[idx] > SOLID_TRANSMITTANCE_THRESHOLD) {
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

  // Estimate direction from safeMaskAbove into the gap centroid.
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
