import { ORIGINAL_DECO_MIN_SCALE } from '../../../constants/editor';
import { contained, place, sample } from './compositor';
import { getBlackFillWasmSync } from './wasmKernel';
import type { Grid, Material, Pose, Shape } from './types';

type Point = { x: number; y: number };

export interface PolygonArc {
  edgeIndices: number[];
  points: Point[];
  chordLen: number;
  midPoint: Point;
  midTangent: number;
  radius: number;
  sagitta: number;
  ccw: boolean;
}

export interface CurvedSprite {
  m: Material;
  arcMid: Point;
  arcAngle: number;
  arcSpan: number;
  arcDepth: number;
  curvature: number;
  score: number;
}

function wrapAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function poseKey(p: Pose): string {
  return `${p.m.part.code}|${p.x}|${p.y}|${p.sx}|${p.sy}|${p.deg}`;
}

function mergedEdges(shape: Shape): { a: Point; b: Point; angle: number; len: number }[] {
  const poly = shape.polygon;
  const list: { a: Point; b: Point; angle: number; len: number }[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const prev = list[list.length - 1];
    if (prev && Math.cos(prev.angle - angle) > 1 - 1e-6) {
      prev.b = b;
      prev.len += len;
    } else if (len > 0) {
      list.push({ a, b, angle, len });
    }
  }
  if (list.length >= 2) {
    const first = list[0];
    const last = list[list.length - 1];
    if (Math.cos(last.angle - first.angle) > 1 - 1e-6) {
      first.a = last.a;
      first.len += last.len;
      list.pop();
    }
  }
  return list;
}

/**
 * Detect smooth curved arc chains on a polygon: maximal consecutive runs of >= 3 edges
 * whose signed exterior turn angles share the same sign and satisfy 4° <= |turn| <= 36°.
 */
export function findPolygonArcs(shape: Shape): PolygonArc[] {
  const edges = mergedEdges(shape);
  const n = edges.length;
  if (n < 3) return [];

  const turns = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    turns[i] = wrapAngle(edges[(i + 1) % n].angle - edges[i].angle);
  }

  const minTurn = (0.5 * Math.PI) / 180;
  const maxTurn = (36 * Math.PI) / 180;
  const isSmooth = (t: number) => Math.abs(t) >= minTurn && Math.abs(t) <= maxTurn;

  // Find a non-smooth break point to start scanning cleanly around the cycle.
  let startOff = 0;
  for (let i = 0; i < n; i++) {
    if (!isSmooth(turns[i]) || Math.sign(turns[i]) !== Math.sign(turns[(i + n - 1) % n])) {
      startOff = (i + 1) % n;
      break;
    }
  }

  const arcs: PolygonArc[] = [];
  let cursor = 0;
  while (cursor < n) {
    const idx0 = (startOff + cursor) % n;
    const t0 = turns[idx0];
    if (!isSmooth(t0)) {
      cursor++;
      continue;
    }
    const sign = Math.sign(t0);
    const edgeIndices: number[] = [idx0];
    let step = 1;
    while (step < n) {
      const idx = (startOff + cursor + step) % n;
      const t = turns[idx];
      if (!isSmooth(t) || Math.sign(t) !== sign) break;
      edgeIndices.push(idx);
      step++;
    }
    // Include the trailing edge after the last smooth turn when it keeps the arc chain contiguous.
    if (edgeIndices.length >= 2) {
      const lastEdge = (edgeIndices[edgeIndices.length - 1] + 1) % n;
      if (!edgeIndices.includes(lastEdge)) edgeIndices.push(lastEdge);
    }
    cursor += Math.max(1, step);

    if (edgeIndices.length < 3) continue;
    const rawRuns: number[][] =
      edgeIndices.length === n && edgeIndices.length >= 6
        ? [edgeIndices.slice(0, Math.floor(n / 2)), edgeIndices.slice(Math.floor(n / 2))]
        : [edgeIndices];
    for (const runIndices of rawRuns) {
      if (runIndices.length < 3) continue;
      const points: Point[] = [edges[runIndices[0]].a];
      for (const ei of runIndices) points.push(edges[ei].b);

      const p0 = points[0];
      const p1 = points[points.length - 1];
      const cdx = p1.x - p0.x;
      const cdy = p1.y - p0.y;
      const chordLen = Math.hypot(cdx, cdy);
      if (chordLen < 1e-3) continue;

      const midTangent = Math.atan2(cdy, cdx);
      const nx = -cdy / chordLen;
      const ny = cdx / chordLen;
      let maxSag = 0;
      let sagIdx = Math.floor(points.length / 2);
      for (let i = 1; i < points.length - 1; i++) {
        const d = Math.abs((points[i].x - p0.x) * nx + (points[i].y - p0.y) * ny);
        if (d > maxSag) {
          maxSag = d;
          sagIdx = i;
        }
      }
      const sagitta = maxSag;
      if (sagitta < 0.4) continue;
      const radius = sagitta > 1e-4 ? (chordLen * chordLen) / (8 * sagitta) + sagitta / 2 : 1e6;
      arcs.push({
        edgeIndices: runIndices,
        points,
        chordLen,
        midPoint: points[sagIdx],
        midTangent,
        radius,
        sagitta,
        ccw: sign > 0
      });
    }
  }
  return arcs;
}

const curvedCache = new WeakMap<Material[], Map<string, CurvedSprite[]>>();

/**
 * Find curved sprites whose convex hull has a solid target-color lip over >= 2 consecutive
 * hull edges with measurable curvature (sagitta >= 1.5px).
 */
export function findCurvedMaterials(pool: Material[], white: boolean, threshold: number): CurvedSprite[] {
  const key = `${white ? 1 : 0}:${threshold}`;
  let byKey = curvedCache.get(pool);
  if (byKey) {
    const hit = byKey.get(key);
    if (hit) return hit;
  } else {
    byKey = new Map();
    curvedCache.set(pool, byKey);
  }

  const rgba = new Float64Array(4);
  const whiteChroma = Math.max(8, threshold);
  const results: CurvedSprite[] = [];

  for (const m of pool) {
    const hull = m.hull;
    if (hull.length < 4) continue;
    const purity = m.blackArea / Math.max(1, m.blackArea + m.colorArea);
    if (purity < 0.28) continue;

    // Pre-measure lip depth along each hull edge.
    const edgeDepth = new Float64Array(hull.length);
    const edgeLen = new Float64Array(hull.length);
    const edgeAngle = new Float64Array(hull.length);
    const edgeValid = new Uint8Array(hull.length);

    for (let i = 0; i < hull.length; i++) {
      const a = hull[i];
      const b = hull[(i + 1) % hull.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      edgeLen[i] = len;
      edgeAngle[i] = Math.atan2(dy, dx);
      if (len < 3) continue;
      let mass = 0;
      let depth = 0;
      for (let k = 1; k < 10; k++) {
        let strip = 0;
        for (let d = 0.5; d <= 5.5; d += 0.5) {
          sample(
            m,
            a.x + (dx * k) / 10 - (dy * d) / len - m.originX - 0.5,
            a.y + (dy * k) / 10 + (dx * d) / len - m.originY - 0.5,
            rgba
          );
          if (rgba[3] < 8) continue;
          const lo = Math.min(rgba[0], rgba[1], rgba[2]);
          const hi = Math.max(rgba[0], rgba[1], rgba[2]);
          const err = white ? 255 - lo : hi;
          if (err > threshold || (white && hi - lo > whiteChroma)) break;
          strip += rgba[3] / 255;
        }
        if (strip > 0) {
          depth += strip / 2;
          mass++;
        }
      }
      if (mass >= 4) {
        const avgD = depth / mass;
        edgeDepth[i] = avgD;
        if (avgD >= 1.4) edgeValid[i] = 1;
      }
    }

    let bestForMat: CurvedSprite | null = null;
    for (let start = 0; start < hull.length; start++) {
      if (!edgeValid[start]) continue;
      let spanLen = edgeLen[start];
      let depthSum = edgeDepth[start] * edgeLen[start];
      const runPts: Point[] = [hull[start], hull[(start + 1) % hull.length]];
      let prevAng = edgeAngle[start];
      let count = 1;

      for (let step = 1; step < Math.min(6, hull.length); step++) {
        const idx = (start + step) % hull.length;
        if (!edgeValid[idx]) break;
        const turn = Math.abs(wrapAngle(edgeAngle[idx] - prevAng));
        if (turn > (45 * Math.PI) / 180) break;
        prevAng = edgeAngle[idx];
        spanLen += edgeLen[idx];
        depthSum += edgeDepth[idx] * edgeLen[idx];
        runPts.push(hull[(idx + 1) % hull.length]);
        count++;

        if (count >= 2 && spanLen >= 18) {
          const p0 = runPts[0];
          const p1 = runPts[runPts.length - 1];
          const cdx = p1.x - p0.x;
          const cdy = p1.y - p0.y;
          const chord = Math.hypot(cdx, cdy);
          if (chord < 14) continue;
          const nx = -cdy / chord;
          const ny = cdx / chord;
          let maxSag = 0;
          let sagPt = runPts[Math.floor(runPts.length / 2)];
          for (let j = 1; j < runPts.length - 1; j++) {
            const d = Math.abs((runPts[j].x - p0.x) * nx + (runPts[j].y - p0.y) * ny);
            if (d > maxSag) {
              maxSag = d;
              sagPt = runPts[j];
            }
          }
          if (maxSag < 1.5) continue;
          const avgDepth = depthSum / spanLen;
          const curvature = maxSag / chord;
          const score = chord * avgDepth * purity * Math.min(1.5, maxSag / 3);
          if (!bestForMat || score > bestForMat.score) {
            bestForMat = {
              m,
              arcMid: sagPt,
              arcAngle: Math.atan2(cdy, cdx),
              arcSpan: chord,
              arcDepth: avgDepth,
              curvature,
              score
            };
          }
        }
      }
    }
    if (bestForMat) results.push(bestForMat);
  }

  results.sort((a, b) => b.score - a.score);
  byKey.set(key, results);
  return results;
}

function scorePose(p: Pose, g: Grid, cells: Uint8Array, white: boolean, threshold: number): number {
  const wasm = getBlackFillWasmSync();
  if (wasm) return wasm.scorePoseRim(p, g, cells, white, threshold, 0);
  const { m, sx, sy, cos, sin } = p;
  const x = m.originX + m.width / 2;
  const y = m.originY + m.height / 2;
  const cx = p.x + x * sx * cos - y * sy * sin;
  const cy = p.y + x * sx * sin + y * sy * cos;
  const w = ((m.width + 1) * Math.abs(sx) * Math.abs(cos) + (m.height + 1) * Math.abs(sy) * Math.abs(sin)) / 2;
  const h = ((m.width + 1) * Math.abs(sx) * Math.abs(sin) + (m.height + 1) * Math.abs(sy) * Math.abs(cos)) / 2;
  const x0 = Math.max(0, Math.floor((cx - w - g.x) / g.step));
  const x1 = Math.min(g.width, Math.ceil((cx + w - g.x) / g.step));
  const y0 = Math.max(0, Math.floor((cy - h - g.y) / g.step));
  const y1 = Math.min(g.height, Math.ceil((cy + h - g.y) / g.step));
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
      const lo = Math.min(rgba[0], rgba[1], rgba[2]);
      const hi = Math.max(rgba[0], rgba[1], rgba[2]);
      const err = white ? 255 - lo : hi;
      if (err > threshold + 2 || (white && hi - lo > whiteChroma)) return 0;
      gain += rgba[3] / 255;
    }
  }
  return gain * stride * stride;
}

function arcHasGaps(arc: PolygonArc, grid: Grid, cells: Uint8Array): boolean {
  for (let i = 0; i < arc.points.length - 1; i++) {
    const a = arc.points[i];
    const b = arc.points[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-3) continue;
    const nx = -dy / len;
    const ny = dx / len;
    const samples = Math.max(3, Math.ceil(len / Math.max(grid.step * 4, 0.25)));
    for (let s = 0; s <= samples; s++) {
      const t = s / samples;
      for (const d of [grid.step * 0.5, 0.12, 0.35]) {
        const wx = a.x + dx * t + nx * d;
        const wy = a.y + dy * t + ny * d;
        const col = Math.floor((wx - grid.x) / grid.step);
        const row = Math.floor((wy - grid.y) / grid.step);
        if (col < 0 || col >= grid.width || row < 0 || row >= grid.height) continue;
        const cv = cells[row * grid.width + col];
        if (cv === 1 || cv === 4) return true;
      }
    }
  }
  return false;
}

/**
 * Plan 1–3 curved sprite placements along smooth polygon arcs instead of dozens of short straight strips.
 */
export function planArcStrips(
  shape: Shape,
  pool: Material[],
  grid: Grid,
  cells: Uint8Array,
  white: boolean,
  threshold: number,
  minScale: number,
  room: number,
  round: number,
  existing?: readonly Pose[],
  minGain = 0
): Pose[] {
  if (room <= 0 || !pool.length) return [];
  const arcs = findPolygonArcs(shape);
  if (!arcs.length) return [];
  const curved = findCurvedMaterials(pool, white, threshold);
  if (!curved.length) return [];

  const floorScale = Math.max(ORIGINAL_DECO_MIN_SCALE, minScale);
  const existingKeys = new Set<string>(existing ? existing.map(poseKey) : []);
  const minScore = Math.max(4, minGain * 0.5);
  const subCount = [2, 3, 1, 2][round % 4];
  const topSprites = curved.slice(0, 4);
  const sprite = topSprites[round % topSprites.length];
  const candidates: { p: Pose; gain: number; cx: number; cy: number; span: number }[] = [];

  for (const arc of arcs) {
    if (!arcHasGaps(arc, grid, cells)) continue;
    const pts = arc.points;
    const segCount = Math.min(subCount, Math.max(1, pts.length - 1));
    const perSub = (pts.length - 1) / segCount;

    for (let si = 0; si < segCount; si++) {
      const i0 = Math.floor(si * perSub);
      const i1 = Math.min(pts.length - 1, Math.max(i0 + 1, Math.ceil((si + 1) * perSub)));
      const p0 = pts[i0];
      const p1 = pts[i1];
      const cdx = p1.x - p0.x;
      const cdy = p1.y - p0.y;
      const subChordLen = Math.hypot(cdx, cdy);
      if (subChordLen < 0.2) continue;
      const chordAngle = Math.atan2(cdy, cdx);
      const nx = -cdy / subChordLen;
      const ny = cdx / subChordLen;

      // Pick the vertex farthest from the chord as the sub-arc apex.
      let maxSag = 0;
      let apex: Point = { x: (p0.x + p1.x) * 0.5, y: (p0.y + p1.y) * 0.5 };
      for (let j = i0 + 1; j < i1; j++) {
        const d = Math.abs((pts[j].x - p0.x) * nx + (pts[j].y - p0.y) * ny);
        if (d > maxSag) {
          maxSag = d;
          apex = pts[j];
        }
      }

      const baseAlong = Math.max(floorScale, subChordLen / Math.max(1, sprite.arcSpan));
      const baseThin = Math.max(floorScale, baseAlong / 4.2);
      const alongX = Math.abs(Math.cos(sprite.arcAngle)) >= Math.abs(Math.sin(sprite.arcAngle));

      for (const scaleFactor of [1.0, 0.88, 0.75]) {
        let sx = Math.max(floorScale, (alongX ? baseAlong : baseThin) * scaleFactor);
        let sy = Math.max(floorScale, (alongX ? baseThin : baseAlong) * scaleFactor);
        if (sx > sy * 4.95) sx = sy * 4.95;
        if (sy > sx * 4.95) sy = sx * 4.95;
        const thin = Math.min(sx, sy);
        const localAngle = Math.atan2(sy * Math.sin(sprite.arcAngle), sx * Math.cos(sprite.arcAngle));
        const span = sprite.arcSpan * Math.hypot(sx * Math.cos(sprite.arcAngle), sy * Math.sin(sprite.arcAngle));

        let placedBest = false;
        for (const inset of [0.002, thin * 0.6, thin * 1.4]) {
          const target = { x: apex.x + nx * inset, y: apex.y + ny * inset };
          const p = place(sprite.m, target, sx, sy, chordAngle - localAngle, sprite.arcMid);
          if (existingKeys.has(poseKey(p))) continue;
          if (!contained(p, shape)) continue;
          const gain = scorePose(p, grid, cells, white, threshold);
          if (gain >= minScore) {
            const pm = p.m;
            const cx = p.x + (pm.originX + pm.width / 2) * p.sx * p.cos - (pm.originY + pm.height / 2) * p.sy * p.sin;
            const cy = p.y + (pm.originX + pm.width / 2) * p.sx * p.sin + (pm.originY + pm.height / 2) * p.sy * p.cos;
            candidates.push({ p, gain, cx, cy, span });
            placedBest = true;
            break;
          }
        }
        if (placedBest) break;
      }
    }
  }

  candidates.sort((a, b) => b.gain - a.gain);
  const picked: Pose[] = [];
  const pickedMeta: { cx: number; cy: number; span: number; p: Pose }[] = [];
  const maxPick = Math.min(room, 16);
  for (let i = 0; i < candidates.length && picked.length < maxPick; i++) {
    const c = candidates[i];
    let overlaps = false;
    for (let j = 0; j < pickedMeta.length; j++) {
      const pm = pickedMeta[j];
      if (pm.p.m !== c.p.m) continue;
      if (Math.hypot(c.cx - pm.cx, c.cy - pm.cy) < Math.min(c.span, pm.span) * 0.35) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) {
      picked.push(c.p);
      pickedMeta.push({ cx: c.cx, cy: c.cy, span: c.span, p: c.p });
    }
  }
  return picked;
}
