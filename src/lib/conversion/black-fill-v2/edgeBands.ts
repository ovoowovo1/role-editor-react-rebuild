import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { findPolygonArcs, planArcStrips } from './arcBands';
import { contained, place, sample } from './compositor';
import type { Grid, Material, Pose, Shape } from './types';
import { getBlackFillWasmSync } from './wasmKernel';

type Point = { x: number; y: number };

export function poseKey(p: Pose): string {
  return `${p.m.part.code}|${p.x}|${p.y}|${p.sx}|${p.sy}|${p.deg}`;
}

// A sprite may have a long opaque lip with a coloured body. Measure the useful
// width of that lip along each hull edge, in texture coordinates.
interface RawRim {
  m: Material;
  pivot: Point;
  angle: number;
  length: number;
  depth: number;
  solidOffset: number;
  mass: number;
}
const rawRimCache = new WeakMap<Material[], Map<string, RawRim[]>>();
function measureRims(pool: Material[], white: boolean, threshold: number): RawRim[] {
  const key = `${white ? 1 : 0}:${threshold}`;
  let byKey = rawRimCache.get(pool);
  if (byKey) {
    const hit = byKey.get(key);
    if (hit) return hit;
  } else {
    byKey = new Map();
    rawRimCache.set(pool, byKey);
  }
  const raw: RawRim[] = [];
  const rgba = new Float64Array(4);
  const whiteChroma = Math.max(8, threshold);
  for (const m of pool)
    for (let i = 0; i < m.hull.length; i++) {
      const a = m.hull[i],
        b = m.hull[(i + 1) % m.hull.length];
      const dx = b.x - a.x,
        dy = b.y - a.y,
        length = Math.hypot(dx, dy);
      if (length < 3) continue;
      let mass = 0,
        depth = 0,
        solidOffsetSum = 0,
        solidOffsetCount = 0;
      for (let k = 1; k < 16; k++) {
        let strip = 0,
          firstSolid = -1;
        for (let d = 0.5; d <= 6; d += 0.25) {
          sample(m, a.x + (dx * k) / 16 - (dy * d) / length - m.originX - 0.5, a.y + (dy * k) / 16 + (dx * d) / length - m.originY - 0.5, rgba);
          if (rgba[3] < 8) continue;
          const lo = Math.min(rgba[0], rgba[1], rgba[2]),
            hi = Math.max(rgba[0], rgba[1], rgba[2]);
          const err = white ? 255 - lo : hi;
          if (err > threshold || (white && hi - lo > whiteChroma)) break;
          if (firstSolid < 0 && rgba[3] >= 245) firstSolid = d;
          strip += rgba[3] / 255;
        }
        if (strip > 0) {
          depth += strip / 4;
          mass++;
        }
        if (firstSolid >= 0) {
          solidOffsetSum += firstSolid;
          solidOffsetCount++;
        }
      }
      if (mass < 5) continue;
      depth /= mass;
      const solidOffset = solidOffsetCount ? solidOffsetSum / solidOffsetCount : white ? 2.0 : 1.0;
      raw.push({
        m,
        pivot: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        angle: Math.atan2(dy, dx),
        length,
        depth,
        solidOffset,
        mass
      });
    }
  byKey.set(key, raw);
  return raw;
}

export function findRims(pool: Material[], white: boolean, threshold: number) {
  return measureRims(pool, white, threshold)
    .map(r => ({
      m: r.m,
      pivot: r.pivot,
      angle: r.angle,
      length: r.length,
      depth: r.depth,
      solidOffset: r.solidOffset,
      // Prefer long lips on compact sprites. Oversized bodies fail containment near vertices.
      score: (Math.min(r.length, 32) * r.depth * (r.mass / 15) ** 2) / Math.max(1, Math.max(r.m.width, r.m.height) / 35)
    }))
    .sort((a, b) => b.score - a.score);
}

// Like findRims, but removes the 32px length cap and size penalty so long black-edge
// sprites (e.g. 84px+ lips) are selected for long straight polygon sides.
export function findLongRims(pool: Material[], white: boolean, threshold: number) {
  return measureRims(pool, white, threshold)
    .map(r => {
      const purity = r.m.blackArea / Math.max(1, r.m.blackArea + r.m.colorArea);
      return {
        m: r.m,
        pivot: r.pivot,
        angle: r.angle,
        length: r.length,
        depth: r.depth,
        solidOffset: r.solidOffset,
        score: Math.min(r.length, 96) * r.depth * (r.mass / 15) ** 2 * Math.sqrt(purity)
      };
    })
    .sort((a, b) => b.score - a.score);
}

export function polygonSides(shape: Shape, wrap = false) {
  const poly = shape.polygon;
  const list: { a: Point; angle: number; len: number }[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i],
      b = poly[(i + 1) % poly.length];
    const angle = Math.atan2(b.y - a.y, b.x - a.x),
      len = Math.hypot(b.x - a.x, b.y - a.y);
    const prev = list[list.length - 1];
    if (prev && Math.cos(prev.angle - angle) > 1 - 1e-10) prev.len += len;
    else if (len > 0) list.push({ a, angle, len });
  }
  if (wrap && list.length >= 2) {
    const first = list[0],
      last = list[list.length - 1];
    if (Math.cos(last.angle - first.angle) > 1 - 1e-10) {
      first.a = last.a;
      first.len += last.len;
      list.pop();
    }
  }
  return list;
}

// Score the underside only where it can show through. Full 8× composition
// still decides acceptance, including the union of all proposed strokes.
function score(p: Pose, g: Grid, cells: Uint8Array, white: boolean, threshold: number, cyanLimit = 0) {
  const wasm = getBlackFillWasmSync();
  if (wasm) return wasm.scorePoseRim(p, g, cells, white, threshold, cyanLimit);
  const { m, sx, sy, cos, sin } = p;
  const x = m.originX + m.width / 2,
    y = m.originY + m.height / 2;
  const cx = p.x + x * sx * cos - y * sy * sin,
    cy = p.y + x * sx * sin + y * sy * cos;
  const w = ((m.width + 1) * sx * Math.abs(cos) + (m.height + 1) * sy * Math.abs(sin)) / 2;
  const h = ((m.width + 1) * sx * Math.abs(sin) + (m.height + 1) * sy * Math.abs(cos)) / 2;
  const x0 = Math.max(0, Math.floor((cx - w - g.x) / g.step)),
    x1 = Math.min(g.width, Math.ceil((cx + w - g.x) / g.step));
  const y0 = Math.max(0, Math.floor((cy - h - g.y) / g.step)),
    y1 = Math.min(g.height, Math.ceil((cy + h - g.y) / g.step));
  const stride = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 50000)));
  const rgba = new Float64Array(4);
  const whiteChroma = Math.max(8, threshold) + 2;
  let gain = 0;
  for (let row = y0; row < y1; row += stride) {
    const dy = g.y + (row + 0.5) * g.step - p.y;
    for (let col = x0; col < x1; col += stride) {
      const i = row * g.width + col;
      if (cells[i] !== 1 && cells[i] !== 4) continue;
      const dx = g.x + (col + 0.5) * g.step - p.x;
      sample(m, (dx * cos + dy * sin) / sx - m.originX - 0.5, (dy * cos - dx * sin) / sy - m.originY - 0.5, rgba);
      if (rgba[3] < 8) continue;
      if (white && cyanLimit > 0 && (Math.min(rgba[1], rgba[2]) - rgba[0]) * rgba[3] > cyanLimit * 255) return 0;
      const lo = Math.min(rgba[0], rgba[1], rgba[2]),
        hi = Math.max(rgba[0], rgba[1], rgba[2]);
      const err = white ? 255 - lo : hi;
      if (err > threshold + 2 || (white && hi - lo > whiteChroma)) return 0;
      gain += rgba[3] / 255;
    }
  }
  return gain * stride * stride;
}

export function edgePlanner(shape: Shape, pool: Material[], grid: Grid, white: boolean, threshold: number, minScale = ORIGINAL_DECO_MIN_SCALE, minGain = 0) {
  const compactRims = findRims(pool, white, threshold);
  const longRims = findLongRims(pool, white, threshold);
  const edges = polygonSides(shape);
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const superBridge = Math.max(floorScale * 7.5, Math.min(0.45, shape.extent * 0.012));
  const bridgeTier = Math.max(floorScale * 4.2, Math.min(0.24, superBridge * 0.52));
  const midTier = Math.max(floorScale * 2.1, Math.min(0.12, bridgeTier * 0.5));
  const tiers = [superBridge, bridgeTier, midTier, floorScale];
  return (cells: Uint8Array, round: number, room: number, existing?: readonly Pose[]) => {
    if ((!compactRims.length && !longRims.length) || room <= 0) return [];
    const compactRim = compactRims[round % 24 < 15 ? 0 : (1 + Math.floor(round / 24)) % Math.min(3, compactRims.length)];
    const longRim = longRims.length ? longRims[round % 12 < 9 ? 0 : Math.min(1, longRims.length - 1)] : compactRim;
    const ratio = [4.85, 3.6, 2.4, 1.5][Math.floor(round / 4) % 4];
    const normal = tiers[round % 4];
    const phase = (round * 0.61803398875) % 1;
    const existingKeys = new Set<string>(existing ? existing.map(poseKey) : []);
    const existingMeta: { m: Material; cx: number; cy: number; cos: number; sin: number; thick: number }[] = [];
    if (existing) {
      for (let ei = 0; ei < existing.length; ei++) {
        const ep = existing[ei];
        const em = ep.m;
        const ecx = ep.x + (em.originX + em.width / 2) * ep.sx * ep.cos - (em.originY + em.height / 2) * ep.sy * ep.sin;
        const ecy = ep.y + (em.originX + em.width / 2) * ep.sx * ep.sin + (em.originY + em.height / 2) * ep.sy * ep.cos;
        existingMeta.push({
          m: em,
          cx: ecx,
          cy: ecy,
          cos: ep.cos,
          sin: ep.sin,
          thick: Math.min(Math.abs(ep.sx), Math.abs(ep.sy))
        });
      }
    }
    const minScore = Math.max(2, 12 - Math.floor(round / 6), minGain * 0.5);
    const candidates: { p: Pose; gain: number; cx: number; cy: number; span: number }[] = [];
    const inset = 0.0008 + 0.0002 * (round % 3);
    const insetList = normal >= bridgeTier ? [inset, normal * 1.6, normal * 3.2] : [inset, normal * 1.4];
    const depthSamples = [grid.step * 0.5, normal * 1.0, normal * 2.2, normal * 4.0, normal * 6.0];
    for (const edge of edges) {
      const rim = edge.len >= 9 && longRims.length > 0 && round % 4 === 0 ? longRim : compactRim;
      const angle = rim.angle;
      const alongX = Math.abs(Math.cos(angle)) > Math.abs(Math.sin(angle));
      const cos = Math.cos(edge.angle),
        sin = Math.sin(edge.angle);
      const maxAlongForEdge = Math.max(floorScale, (edge.len * 0.96) / Math.max(1, rim.length));
      const longScale = Math.min(normal * ratio, normal * 4.9, maxAlongForEdge);
      let sx = Math.max(floorScale, alongX ? longScale : normal);
      let sy = Math.max(floorScale, alongX ? normal : longScale);
      if (sx > sy * 4.95) sx = sy * 4.95;
      if (sy > sx * 4.95) sy = sx * 4.95;
      const localAngle = Math.atan2(sy * Math.sin(angle), sx * Math.cos(angle));
      const span = rim.length * Math.hypot(sx * Math.cos(angle), sy * Math.sin(angle));

      // Project same-tier aligned existing strips into this edge's local (along, dist) frame
      // to avoid diagonal world-AABB false positives.
      const edgeExisting: { along: number; dist: number }[] = [];
      if (existingMeta.length) {
        const maxDist = normal * 6 + 0.5;
        for (let ei = 0; ei < existingMeta.length; ei++) {
          const em = existingMeta[ei];
          if (Math.abs(em.thick - normal) > normal * 0.35) continue;
          if (em.m !== rim.m && Math.abs(em.cos * cos + em.sin * sin) <= 0.92) continue;
          const eAlong = (em.cx - edge.a.x) * cos + (em.cy - edge.a.y) * sin;
          const eDist = (em.cy - edge.a.y) * cos - (em.cx - edge.a.x) * sin;
          if (eAlong >= -span && eAlong <= edge.len + span && eDist >= -0.2 && eDist <= maxDist) {
            edgeExisting.push({ along: eAlong, dist: eDist });
          }
        }
      }

      // Gap-anchored interval detection along this edge: only cover uncovered/seam spans.
      const binCount = Math.max(1, Math.min(120, Math.ceil(edge.len / Math.max(grid.step * 4, 0.05))));
      const binSize = edge.len / binCount;
      const hasGap = new Uint8Array(binCount);
      let anyGap = false;
      for (let bi = 0; bi < binCount; bi++) {
        const along = (bi + 0.5) * binSize;
        for (let di = 0; di < depthSamples.length; di++) {
          const d = depthSamples[di];
          const wx = edge.a.x + cos * along - sin * d;
          const wy = edge.a.y + sin * along + cos * d;
          const col = Math.floor((wx - grid.x) / grid.step);
          const row = Math.floor((wy - grid.y) / grid.step);
          if (col < 0 || col >= grid.width || row < 0 || row >= grid.height) continue;
          const cv = cells[row * grid.width + col];
          if (cv === 1 || cv === 4) {
            hasGap[bi] = 1;
            anyGap = true;
            break;
          }
        }
      }
      if (!anyGap) continue;
      const mergeTol = span * 0.35;
      const intervals: [number, number][] = [];
      let start = -1,
        end = -1;
      for (let bi = 0; bi < binCount; bi++) {
        if (!hasGap[bi]) continue;
        const bStart = bi * binSize,
          bEnd = (bi + 1) * binSize;
        if (start < 0) {
          start = bStart;
          end = bEnd;
        } else if (bStart - end <= mergeTol) {
          end = bEnd;
        } else {
          intervals.push([start, end]);
          start = bStart;
          end = bEnd;
        }
      }
      if (start >= 0) intervals.push([start, end]);

      const alongTol = span * 0.25;
      const distTol = Math.max(0.05, normal * 0.5);
      for (let ii = 0; ii < intervals.length; ii++) {
        const [segStart, segEnd] = intervals[ii];
        const segLen = Math.max(span * 0.5, segEnd - segStart);
        const count = Math.max(1, Math.ceil(segLen / (span * 0.88)));
        for (let j = 0; j < count; j++) {
          const frac = round < 3 ? (j + 0.5) / count : (j + 0.2 + phase * 0.6) / count;
          const rawAlong = segStart + frac * (segEnd - segStart);
          const along = Math.min(Math.max(span * 0.505, rawAlong), edge.len - span * 0.505);
          // At bridge scale, a valid rim just inside the edge is not
          // necessarily the best use of a scarce layer. Score the deeper
          // alternatives too, while leaving fine seam proposals unchanged.
          let bestInset: (typeof candidates)[number] | undefined;
          for (let ki = 0; ki < insetList.length; ki++) {
            const insetVal = insetList[ki];
            const pos = { x: edge.a.x + cos * along - sin * insetVal, y: edge.a.y + sin * along + cos * insetVal };
            const p = place(rim.m, pos, sx, sy, edge.angle - localAngle, rim.pivot);
            if (existingKeys.has(poseKey(p))) break;
            if (!contained(p, shape)) continue;
            const pm = p.m;
            const pcx = p.x + (pm.originX + pm.width / 2) * p.sx * p.cos - (pm.originY + pm.height / 2) * p.sy * p.sin;
            const pcy = p.y + (pm.originX + pm.width / 2) * p.sx * p.sin + (pm.originY + pm.height / 2) * p.sy * p.cos;
            if (edgeExisting.length) {
              const pAlong = (pcx - edge.a.x) * cos + (pcy - edge.a.y) * sin;
              const pDist = (pcy - edge.a.y) * cos - (pcx - edge.a.x) * sin;
              let dupExisting = false;
              for (let ei = 0; ei < edgeExisting.length; ei++) {
                const ex = edgeExisting[ei];
                if (Math.abs(pAlong - ex.along) < alongTol && Math.abs(pDist - ex.dist) < distTol) {
                  dupExisting = true;
                  break;
                }
              }
              if (dupExisting) break;
            }
            const gain = score(p, grid, cells, white, threshold);
            if (gain >= minScore && (!bestInset || gain > bestInset.gain)) {
              bestInset = { p, gain, cx: pcx, cy: pcy, span };
              if (normal < bridgeTier) break;
            }
          }
          if (bestInset) candidates.push(bestInset);
        }
      }
    }
    candidates.sort((a, b) => b.gain - a.gain);
    const picked: Pose[] = [];
    const pickedMeta: { cx: number; cy: number; span: number; p: Pose }[] = [];
    const maxPick = Math.min(room, 12);
    for (let ci = 0; ci < candidates.length && picked.length < maxPick; ci++) {
      const c = candidates[ci];
      const p = c.p;
      let heavilyOverlaps = false;
      for (let bi = 0; bi < pickedMeta.length; bi++) {
        const pb = pickedMeta[bi];
        if (pb.p.m !== p.m) continue;
        if (Math.abs(Math.cos(((pb.p.deg - p.deg) * Math.PI) / 180)) <= 0.92) continue;
        const distCenters = Math.hypot(c.cx - pb.cx, c.cy - pb.cy);
        if (distCenters < Math.min(c.span, pb.span) * 0.28) {
          heavilyOverlaps = true;
          break;
        }
      }
      if (!heavilyOverlaps) {
        picked.push(p);
        pickedMeta.push({ cx: c.cx, cy: c.cy, span: c.span, p });
      }
    }
    return picked;
  };
}

// Failed groups are retried in halves, so one exposed coloured core cannot
// exclude every other edge. Interleave general repairs after the first wave.
export function bandSearch(shape: Shape, pool: Material[], grid: Grid, white: boolean, threshold: number, minScale = ORIGINAL_DECO_MIN_SCALE, minGain = 0) {
  const plan = edgePlanner(shape, pool, grid, white, threshold, minScale, minGain);
  const hasArcs = findPolygonArcs(shape).length > 0;
  let round = 0;
  let arcRound = 0;
  const retry: Pose[][] = [];
  let previous: Pose[] | undefined;
  let base: Pose[] | undefined;
  return (stack: Pose[], cells: Uint8Array, seed: number, cap: number) => {
    const room = cap - stack.length;
    if (room <= 0) return null;
    if (base === stack && previous && previous.length > 1 && retry.length < 6) {
      const mid = Math.ceil(previous.length / 2);
      retry.push(previous.slice(mid), previous.slice(0, mid));
    }
    previous = undefined;
    if (hasArcs && seed % 8 === 5 && !retry.length) {
      const arcGroup = planArcStrips(shape, pool, grid, cells, white, threshold, minScale, room, arcRound++, stack, minGain);
      if (arcGroup.length) {
        previous = arcGroup.slice(0, room);
        base = stack;
        return [...previous, ...stack];
      }
    }
    if (seed % 4 === 3 || (round >= 12 && seed % 2 === 1)) return null;
    const group = retry.pop() ?? plan(cells, round++, room, stack);
    if (!group.length) return null;
    previous = group.slice(0, room);
    base = stack;
    return [...previous, ...stack];
  };
}

// Once only isolated outer samples remain, snap the support line as close to
// the polygon as editor rounding permits. Slide parallel to the edge to find
// a legal rounded translation instead of moving the hull outside the target.
export function finishRim(
  shape: Shape,
  pool: Material[],
  grid: Grid,
  cells: Uint8Array,
  threshold: number,
  room: number,
  round: number,
  white = false,
  existing?: readonly Pose[],
  cyanLimit = 0,
  minScale = ORIGINAL_DECO_MIN_SCALE,
  minGain = 0
) {
  const rims = findRims(pool, white, threshold);
  if (!rims.length || room <= 0) return [];
  const rim = rims[round % Math.min(3, rims.length)];
  const edges = polygonSides(shape).map(edge => ({ ...edge, c: Math.cos(edge.angle), s: Math.sin(edge.angle) }));
  const existingKeys = new Set<string>(existing ? existing.map(poseKey) : []);
  const limit = Math.min(room, 96);
  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const alongX = Math.abs(Math.cos(rim.angle)) > 0.7;
  const rgba = new Float64Array(4);
  const whiteChroma = Math.max(8, threshold);
  const useTight = round % 4 >= 2;
  const wideFactor = [4.8, 4.0, 3.0, 2.0][round % 4];
  const insetBase = white ? 0.0002 : 0.00012;
  const group: Pose[] = [];
  const last = new Map<number, number[]>();
  // Uncovered outer samples are sparse at the rim-finishing stage.
  // Native typed-array search preserves exact row-major candidate order.
  for (let i = 0; i < cells.length && group.length < limit; i++) {
    if (cells[i] !== 1) {
      i = cells.indexOf(1, i + 1);
      if (i < 0) break;
    }
    const x = grid.x + ((i % grid.width) + 0.5) * grid.step,
      y = grid.y + (Math.floor(i / grid.width) + 0.5) * grid.step;
    for (let j = 0; j < edges.length; j++) {
      const edge = edges[j],
        { c, s } = edge;
      const dist = (y - edge.a.y) * c - (x - edge.a.x) * s;
      if (dist < 0 || dist > 2 * grid.step) continue;
      const along = (x - edge.a.x) * c + (y - edge.a.y) * s;
      if (along < 0 || along > edge.len) continue;
      const thin = useTight ? floorScale : Math.max(floorScale, Math.min(dist / Math.max(1.05, rim.solidOffset * 1.08), shape.extent * 0.002));
      const wide = Math.min(thin * 4.9, Math.max(floorScale, thin * wideFactor));
      const sx = alongX ? wide : thin;
      const sy = alongX ? thin : wide;
      const angle = Math.atan2(sy * Math.sin(rim.angle), sx * Math.cos(rim.angle));
      const span = rim.length * wide * 0.76;
      const used = last.get(j) ?? [];
      if (used.some(u => Math.abs(u - along) < span / 2)) break;
      let best: Pose | undefined,
        bestAlpha = 0,
        closest = Infinity;
      for (let k = 0; k < 26; k++) {
        const offset = along + span * (((k * 0.61803398875 + round * 0.37) % 1) - 0.5);
        const pos = { x: edge.a.x + offset * c - insetBase * s, y: edge.a.y + offset * s + insetBase * c };
        const p = place(rim.m, pos, sx, sy, edge.angle - angle, rim.pivot);
        const key = poseKey(p);
        if (existingKeys.has(key)) continue;
        const u = p.x + rim.pivot.x * sx * p.cos - rim.pivot.y * sy * p.sin;
        const v = p.y + rim.pivot.x * sx * p.sin + rim.pivot.y * sy * p.cos;
        const inset = (v - edge.a.y) * c - (u - edge.a.x) * s;
        if (inset < 0 || inset >= dist || !contained(p, shape)) continue;
        const dx = x - p.x,
          dy = y - p.y;
        sample(rim.m, (dx * p.cos + dy * p.sin) / p.sx - rim.m.originX - 0.5, (dy * p.cos - dx * p.sin) / p.sy - rim.m.originY - 0.5, rgba);
        if (rgba[3] < 200) continue;
        if (white && cyanLimit > 0 && (Math.min(rgba[1], rgba[2]) - rgba[0]) * rgba[3] > cyanLimit * 255) continue;
        const lo = Math.min(rgba[0], rgba[1], rgba[2]),
          hi = Math.max(rgba[0], rgba[1], rgba[2]);
        const err = white ? 255 - lo : hi;
        if (err > threshold || (white && hi - lo > whiteChroma)) continue;
        const sVal = score(p, grid, cells, white, threshold, cyanLimit);
        if (sVal <= 0 || (minGain >= 64 && sVal < minGain * 0.5)) continue;
        const isSolid = rgba[3] >= 245;
        const bestSolid = bestAlpha >= 245;
        if ((isSolid && !bestSolid) || (isSolid === bestSolid && (inset < closest || (inset === closest && rgba[3] > bestAlpha)))) {
          best = p;
          bestAlpha = rgba[3];
          closest = inset;
        }
      }
      if (best) {
        existingKeys.add(poseKey(best));
        group.push(best);
        used.push(along);
        last.set(j, used);
      }
      break;
    }
  }
  return group;
}

export function rimFinisher(
  shape: Shape,
  pool: Material[],
  grid: Grid,
  white: boolean,
  threshold: number,
  cyanLimit = 0,
  minScale = ORIGINAL_DECO_MIN_SCALE,
  minGain = 0
) {
  let round = 0;
  const retry: Pose[][] = [];
  let previous: Pose[] | undefined;
  let base: Pose[] | undefined;
  return {
    hasPending() {
      return retry.length > 0 || (previous !== undefined && previous.length > 1);
    },
    next(stack: Pose[], cells: Uint8Array, cap: number): Pose[] | null {
      const room = cap - stack.length;
      if (room <= 0) return null;
      if (base === stack && previous && previous.length > 1 && retry.length < 10) {
        const mid = Math.ceil(previous.length / 2);
        retry.push(previous.slice(mid), previous.slice(0, mid));
      }
      previous = undefined;
      const group = retry.pop() ?? finishRim(shape, pool, grid, cells, threshold, room, round++, white, stack, cyanLimit, minScale, minGain);
      if (!group.length) return null;
      previous = group.slice(0, room);
      base = stack;
      return [...previous, ...stack];
    }
  };
}
