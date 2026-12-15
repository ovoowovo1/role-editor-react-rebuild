import { clamp } from '../../math';
import type { BlackFillMaterial } from '../blackAreaFillMaterials';
import { pointInPolygon } from '../pinOutlineGeometry';
import {
  evaluatePlacementWithMasks,
  paintCandidateBlackIntoMask
} from './evaluationAndRaster';
import { computeSafeInteriorInfo } from './interiorAnalysis';
import {
  MAX_SOLVER_SCALE,
  MIN_SOLVER_SCALE,
  type FillGrid,
  type FrontierAnchor,
  type PlacedCandidate,
  type PlacementPose
} from './types';
import {
  collectFrontierAnchors,
  findNearestPolygonEdgeAndCorner,
  insertTopCandidateSeed,
  makeFlushWallPose,
  refineCandidateWithMasks,
  refineMicroCandidateWithMasks
} from './wavefrontSearch';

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
    const insertSeed = (cand: PlacedCandidate) => insertTopCandidateSeed(topSeeds, cand, 3);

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
  const insertSeed = (cand: PlacedCandidate) => insertTopCandidateSeed(topSeeds, cand, 3);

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
