import { contained, place, toWorld } from './compositor';
import { distancePointToSegmentSquared } from '../pinOutlineGeometry';
import { buildSinkMask, polygonChordV, splitConnectedMask, type SinkRect } from './whiteSinkMask';
import type { WhiteMaterialSpec } from './whiteFillPocket';
import { runPinwheelCascade, type PinwheelOptions, type PinwheelVerifyResult } from './whitePinwheelCascade';
import type { Material, Pose, Shape } from './types';

/**
 * Build a straight, zero-tilt backward-grown block whose trailing non-white body terminates
 * strictly inside `rect`. Dynamic lateral steering lets ribbons track tapered triangular lobes
 * while keeping trailing non-white bodies strictly inside `[rect.vLo, rect.vHi]`.
 * Returned base-first so it can be prepended underneath the existing stack (`blk.concat(cur)`).
 */
export function buildSinkBlock(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  angle: number,
  rect: SinkRect,
  gap: number,
  lim: number,
  flip: 1 | -1,
  pad: number,
  steer = false,
): Pose[] {
  if (lim < 1) return [];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const vCenterInit = (rect.vLo + rect.vHi) * 0.5;
  const usableW = rect.vHi - rect.vLo - pad * 2;
  if (usableW < 0.3) return [];
  const syMax = Math.min(4.95, usableW / spec.effectiveLen);
  const uNear = rect.uNear;
  const uFar = rect.uFar - pad;
  if (uFar - uNear < 0.6) return [];

  const st: Pose[] = [];
  const rim = spec.contour;
  let u = uNear + (rim ? 0 : Math.min(0.6, (uFar - uNear) * 0.14));
  let curSy = syMax;
  let curV = vCenterInit;
  let lastV = vCenterInit;
  // For third_deco_45, exact one-sided edge-sealing taper keeps the pure-white edge fixed while
  // pulling the cyan-prone row-01 edge inward by 2*halfW*taper per step -> zero cyan side lines!
  const thirdTaper = spec.taper ?? 0.014;
  // Monotonic Shadow Subset Invariant: every subsequent stamp `i` (drawn UNDER stamp `i-1`)
  // keeps its full lateral interval `[v - halfW, v + halfW]` strictly inside `[shadowLo, shadowHi]`
  // of stamp `i-1`, guaranteeing zero sideways cyan/orange bleed!
  let shadowLo = rect.vLo + pad;
  let shadowHi = rect.vHi - pad;

  for (let i = 0; i < lim; i++) {
    let vUse = curV;
    if (steer) {
      const chord = polygonChordV(shape.polygon, c, s, u);
      if (chord) {
        const chordW = chord[1] - chord[0];
        const maxSyChord = (chordW * 0.96) / spec.effectiveLen;
        if (maxSyChord < curSy && maxSyChord >= 0.015) {
          curSy = Math.max(0.015, maxSyChord);
        }
        const halfW = curSy * spec.effectiveLen * 0.5;
        const minV = shadowLo + halfW;
        const maxV = shadowHi - halfW;
        if (maxV >= minV) {
          const targetV = (chord[0] + chord[1]) * 0.5;
          vUse = Math.max(minV, Math.min(maxV, targetV));
          curV = vUse;
        }
      }
    }

    const sx = Math.min(4.95, (uFar - u) / spec.bodyDepth, curSy * 4.92);
    if (sx < 0.015 || sx < curSy * 0.201) break;
    const makePose = (vv: number, dScale: number, wScale: number) => {
      const at = { x: u * c - vv * s, y: u * s + vv * c };
      if (rim && st.length) {
        const previous = st[st.length - 1];
        const priorAngle = Math.atan2(previous.sin, previous.cos);
        const slope = Math.atan(rim.slope * dScale / (wScale * flip));
        const oldSlope = Math.atan(rim.slope * previous.sx / previous.sy);
        const theta = priorAngle + (slope - oldSlope) * 0.15;
        const edge = toWorld(previous, rim.center);
        const step = gap * rim.width * previous.sx;
        const shift = vv - lastV;
        return place(m, {x:edge.x-step*c-shift*s, y:edge.y-step*s+shift*c},
          dScale, wScale * flip, theta, rim.center);
      }
      return spec.third
        ? place(m, at, dScale, wScale * flip, angle, spec.pivot)
        : place(m, at, wScale * flip, dScale, angle + Math.PI / 2, spec.pivot);
    };

    let p = makePose(vUse, sx, curSy);
    if (!contained(p, shape)) {
      let ok: Pose | null = null;
      const chord = steer ? polygonChordV(shape.polygon, c, s, u) : null;
      const targetV = chord ? (chord[0] + chord[1]) * 0.5 : vUse;
      for (const f of [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.14]) {
        const nextSy = curSy * f;
        if (nextSy < 0.012) break;
        const d2 = Math.min(sx, nextSy * 4.92);
        if (d2 < 0.015 || d2 < nextSy * 0.201) continue;
        const halfW = nextSy * spec.effectiveLen * 0.5;
        const minV = shadowLo + halfW;
        const maxV = shadowHi - halfW;
        const tryVs =
          steer && maxV >= minV
            ? [
                Math.max(minV, Math.min(maxV, targetV)),
                Math.max(minV, Math.min(maxV, (vUse + targetV) * 0.5)),
                Math.max(minV, Math.min(maxV, vUse)),
              ]
            : [vUse];
        for (const tv of tryVs) {
          const q = makePose(tv, d2, nextSy);
          if (contained(q, shape)) {
            ok = q;
            curSy = nextSy;
            curV = tv;
            vUse = tv;
            break;
          }
        }
        if (ok) break;
      }
      if (!ok) break;
      p = ok;
    }
    lastV = vUse;
    st.push(p);
    if (steer) {
      // Tighten shadow bounds to the placed stamp's solid white span so deeper stamps never peek out sideways.
      const solidHalfW = curSy * spec.effectiveLen * 0.46;
      shadowLo = Math.max(shadowLo, vUse - solidHalfW);
      shadowHi = Math.min(shadowHi, vUse + solidHalfW);
      if (shadowHi - shadowLo < 0.3) break;
    }
    if (spec.third) {
      // Exact one-sided edge seal: shift center by +halfW*taper*flip and shrink sy by (1-taper).
      // Pure-white edge stays fixed; cyan-prone row-01 edge pulls inward by 2*halfW*taper under previous stamp.
      const deltaHalfW = curSy * (spec.effectiveLen * 0.5) * thirdTaper;
      curV += deltaHalfW * flip;
      curSy *= 1 - thirdTaper;
      if (curSy < 0.015) break;
    } else {
      curSy *= 0.999;
    }
    const actualD = spec.third ? Math.abs(p.sx) : Math.abs(p.sy);
    u -= gap * actualD;
  }

  return st.reverse();
}

// Plan in paint order. The first white rim faces the boundary, and the last
// coloured tip must fit under the pocket or an already verified white patch.
export function outsideInBlock(
  shape: Shape, m: Material, spec: WhiteMaterialSpec, angle: number, rect: SinkRect,
  gap: number, limit: number, flip: 1 | -1, pad: number,
): Pose[] {
  const c = Math.cos(angle), s = Math.sin(angle);
  const mid = (rect.vHi + rect.vLo) / 2;
  const chord = polygonChordV(shape.polygon, -s, c, mid);
  if (!chord) return [];
  const boundary = -chord[1];
  const tip = rect.uFar - pad;
  const depth = spec.bodyDepth;
  const width = Math.min(4.95, (rect.width - 2 * pad) / spec.effectiveLen);
  if (width <= 0 || tip <= rect.uNear) return [];
  const inner = Math.min(4.95, width * 4.9, (tip - rect.uNear) / depth);
  if (inner < width / 5) return [];
  const ratio = 1 + gap / depth;
  const taper = spec.third ? 1 - (spec.taper ?? 0.014) : 1;
  // The maximum reach follows from the number of overlapping white rims
  // available. Try the boundary first, then pull back until the hull fits.
  const reach = Math.min(4.95, (tip - boundary) / depth, inner * ratio ** (limit - 1));
  if (reach < inner) return [];
  const pose = (size: number, span: number) => {
    const u = tip - size * depth;
    const v = mid + flip * (width - span) * spec.effectiveLen / 2;
    const at = {x:u*c-v*s, y:u*s+v*c};
    return spec.third ? place(m, at, size, span * flip, angle, spec.pivot)
      : place(m, at, span * flip, size, angle + Math.PI/2, spec.pivot);
  };
  for (let outer = reach; outer >= inner * 0.999; outer /= ratio) {
    const steps = Math.min(limit - 1, Math.ceil(Math.log(outer / inner) / Math.log(ratio) - 1e-8));
    const span = width * taper ** steps;
    if (outer > 5 * span || !contained(pose(outer, span), shape)) continue;
    const stack: Pose[] = [];
    for (let j = steps; j >= 0; j--) {
      const size = inner * (outer / inner) ** (j / Math.max(1, steps));
      const p = pose(size, width * taper ** j);
      if (!contained(p, shape)) return [];
      stack.push(p);
    }
    return stack;
  }
  return [];
}

/**
 * Full-polygon straight zero-tilt base sweep (for `!concentrateCyan` coverage mode and `royal`).
 * Covers the long axis quickly with clean spacing and shrinks uniformly if curved outlines reject corners.
 */
export function buildBaseSweep(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  angle: number,
  gap: number,
  budget: number,
  flip: 1 | -1,
  sideOffsetRatio = 0,
): Pose[] {
  if (budget < 1) return [];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const along = shape.polygon.map((p) => p.x * c + p.y * s);
  const across = shape.polygon.map((p) => p.y * c - p.x * s);
  const lo = Math.min(...along);
  const hi = Math.max(...along);
  const left = Math.min(...across);
  const right = Math.max(...across);
  const breadth = right - left;
  const span = Math.min(4.95, Math.max(0.05, (breadth / spec.effectiveLen) * 0.92));
  const side = (left + right) * 0.5 + breadth * sideOffsetRatio;
  const depth = spec.bodyDepth + 1.2;
  const start = lo + (hi - lo) * 0.08;
  const end = Math.max(start, hi - Math.max(span * 0.205 * depth, (hi - start) * Math.pow(Math.max(0.01, 1 - gap / depth), Math.max(1, budget - 1))));
  if (end === start && budget > 1) return [];
  const ratio = Math.pow(Math.max(0.01, (hi - end) / (hi - start)), 1 / Math.max(1, budget - 1));

  const plan: Pose[] = [];
  const stack: Pose[] = [];
  for (let i = 0; i < budget; i++) {
    const x = hi - (hi - start) * Math.pow(ratio, i);
    const size = Math.min(4.95, span * 4.92, (hi - x) / depth, (x - lo) / (spec.third ? 2.4 : 1.1));
    if (size < 0.005) continue;
    const at = { x: x * c - side * s, y: x * s + side * c };
    const pose = spec.third
      ? place(m, at, size, span * flip, angle, spec.pivot)
      : place(m, at, span * flip, size, angle + Math.PI / 2, spec.pivot);
    plan.push(pose);
    if (contained(pose, shape)) stack.push(pose);
  }
  if (stack.length >= budget * 0.85) return stack;
  for (const factor of [0.88, 0.76, 0.64, 0.52, 0.4]) {
    const smaller: Pose[] = [];
    for (const p of plan) {
      const x = shape.focus.x + (p.x - shape.focus.x) * factor;
      const y = shape.focus.y + (p.y - shape.focus.y) * factor;
      const q = place(m, { x, y }, p.sx * factor, p.sy * factor, (p.deg * Math.PI) / 180, { x: 0, y: 0 });
      if (contained(q, shape)) smaller.push(q);
    }
    if (smaller.length >= budget * 0.9 || smaller.length > stack.length * 1.5) return smaller;
  }
  return stack;
}

/**
 * Multi-band parallel sweep (for `!concentrateCyan` coverage mode and `royal`).
 * Covers wide rectangles/circles efficiently with alternating mirror flips.
 */
export function buildMultiBandSweep(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  angle: number,
  rows: number,
  gap: number,
  budget: number,
): Pose[] {
  const r = Math.max(2, Math.min(4, rows));
  const perRow = Math.max(2, Math.floor(budget / r));
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const along = shape.polygon.map((p) => p.x * c + p.y * s);
  const across = shape.polygon.map((p) => p.y * c - p.x * s);
  const lo = Math.min(...along);
  const hi = Math.max(...along);
  const left = Math.min(...across);
  const right = Math.max(...across);
  const bandH = (right - left) / r;
  // Generous lateral overlap eliminates curved-rim seams (especially royal_deco_47).
  const overlapMult = spec.third ? 1.08 : 1.32;
  const span = Math.min(4.95, Math.max(0.05, (bandH * overlapMult) / spec.effectiveLen));
  const depth = spec.bodyDepth + 1.0;
  const stack: Pose[] = [];

  const stepBias = Math.max(0.85, Math.min(1.15, gap / Math.max(0.01, spec.baseGap)));
  // Order outer bands first so the band nearest `shape.focus` lands on top.
  const focusV = shape.focus.y * c - shape.focus.x * s;
  const rowOrder = Array.from({ length: r }, (_, idx) => idx).sort((a, b) => {
    const va = left + (a + 0.5) * bandH;
    const vb = left + (b + 0.5) * bandH;
    return Math.abs(vb - focusV) - Math.abs(va - focusV);
  });
  for (const row of rowOrder) {
    const flip: 1 | -1 = row % 2 === 0 ? 1 : -1;
    const vMid = left + (row + 0.5) * bandH;
    const start = lo + (hi - lo) * 0.08;
    const end = Math.max(start, hi - Math.max(span * 0.22 * depth, (hi - start) * 0.14 * stepBias));
    const ratio = Math.pow(Math.max(0.02, (hi - end) / Math.max(0.1, hi - start)), 1 / Math.max(1, perRow - 1));
    for (let i = 0; i < perRow && stack.length < budget; i++) {
      const u = hi - (hi - start) * Math.pow(ratio, i);
      const size = Math.min(4.95, span * 4.92, (hi - u) / depth, (u - lo) / (spec.third ? 2.2 : 1.0));
      if (size < 0.005) continue;
      const at = { x: u * c - vMid * s, y: u * s + vMid * c };
      const pose = spec.third
        ? place(m, at, size, span * flip, angle, spec.pivot)
        : place(m, at, span * flip, size, angle + Math.PI / 2, spec.pivot);
      if (contained(pose, shape)) stack.push(pose);
    }
  }
  return stack;
}

/**
 * Polygon-contour inward-collapsing vortex shell (learned from human `role-2025-06-02T234950.915.twrole`).
 * Samples evenly along the actual target polygon boundary and shrinks concentric rings
 * smoothly toward `center` (typically `shape.focus`, the orange dump centroid), placing outer
 * rings underneath inner rings so every inner ring covers the outer ring's non-white belly.
 */
export function buildContourVortex(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  gap: number,
  budget: number,
  seed: number,
  useFocus = true,
): Pose[] {
  const poly = shape.polygon;
  if (budget < 6 || poly.length < 3) return [];

  // Compute signed area so outward edge normals are always oriented outward.
  let area2 = 0;
  let polyCx = 0;
  let polyCy = 0;
  const segLen: number[] = [];
  let perim = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    area2 += a.x * b.y - b.x * a.y;
    polyCx += a.x;
    polyCy += a.y;
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    segLen.push(l);
    perim += l;
  }
  if (perim < 1e-4) return [];
  polyCx /= poly.length;
  polyCy /= poly.length;
  const ccw = area2 >= 0 ? 1 : -1;
  const center = useFocus ? shape.focus : { x: polyCx, y: polyCy };

  // Average radial distance from boundary to sink center.
  let avgDist = 0;
  for (let i = 0; i < poly.length; i++) {
    avgDist += Math.hypot(poly[i].x - center.x, poly[i].y - center.y);
  }
  avgDist = Math.max(2, avgDist / poly.length);

  const ringCountChoices = [
    Math.max(4, Math.min(26, Math.round(Math.sqrt(budget) * 0.9))),
    Math.max(4, Math.min(30, Math.round(Math.sqrt(budget) * 1.15))),
    Math.max(4, Math.min(22, Math.round(Math.sqrt(budget) * 0.72))),
  ];
  const basePerRing = Math.max(6, Math.min(32, Math.round(budget / ringCountChoices[seed % ringCountChoices.length])));
  const rings = Math.max(3, Math.floor(budget / Math.max(4, basePerRing * 0.65)));
  const flipBase: 1 | -1 = seed % 2 === 0 ? 1 : -1;
  const overlapMult = spec.third ? 1.25 : 1.45;

  const sampleBoundary = (sDist: number) => {
    let rem = ((sDist % perim) + perim) % perim;
    for (let i = 0; i < poly.length; i++) {
      const l = segLen[i];
      if (rem <= l || i === poly.length - 1) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        const t = l > 1e-6 ? rem / l : 0;
        const dx = (b.x - a.x) / Math.max(1e-6, l);
        const dy = (b.y - a.y) / Math.max(1e-6, l);
        // Inward normal for CCW polygon is (-dy, dx); for CW is (dy, -dx).
        return {
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          inx: -dy * ccw,
          iny: dx * ccw,
        };
      }
      rem -= l;
    }
    return { x: poly[0].x, y: poly[0].y, inx: 0, iny: 1 };
  };

  const stack: Pose[] = [];
  let t = 0.03;
  const phase = (seed * 0.6180339887) % 1;

  for (let ri = 0; ri < rings && stack.length < budget && t < 0.96; ri++) {
    const scaleRing = Math.max(0.12, 1 - t);
    const nPts = Math.max(
      4,
      Math.min(budget - stack.length, Math.round(basePerRing * Math.pow(scaleRing, 0.55))),
    );
    const ringChord = (perim * scaleRing) / Math.max(1, nPts);
    const ringFlip: 1 | -1 = ri % 2 === 0 ? flipBase : flipBase === 1 ? -1 : 1;
    let avgDepthScale = 0;
    let placedInRing = 0;

    for (let j = 0; j < nPts && stack.length < budget; j++) {
      const sDist = ((j + ((ri * 0.37 + phase) % 1)) / nPts) * perim;
      const bp = sampleBoundary(sDist);
      const qx = bp.x + (center.x - bp.x) * t;
      const qy = bp.y + (center.y - bp.y) * t;
      const toCx = center.x - qx;
      const toCy = center.y - qy;
      const dist = Math.hypot(toCx, toCy);
      if (dist < 0.35) continue;

      const radX = toCx / dist;
      const radY = toCy / dist;
      // Blend inward edge normal (near boundary) with radial vector to dump center (inner rings).
      const blend = Math.min(1, t * 1.4);
      const dirX = bp.inx * (1 - blend) + radX * blend;
      const dirY = bp.iny * (1 - blend) + radY * blend;
      const ang = Math.atan2(dirY, dirX);

      const wScale = Math.min(4.95, Math.max(0.05, (ringChord * overlapMult) / spec.effectiveLen));
      const dScale = Math.min(4.95, wScale * 4.6, (dist * 0.92) / spec.bodyDepth);
      if (dScale < 0.015 || dScale < wScale * 0.205) continue;

      const makeAt = (tAdj: number, fScale: number) => {
        const px = bp.x + (center.x - bp.x) * tAdj;
        const py = bp.y + (center.y - bp.y) * tAdj;
        const ws = Math.max(0.012, wScale * fScale);
        const ds = Math.min(4.95, Math.max(0.015, dScale * fScale), ws * 4.85);
        return spec.third
          ? place(m, { x: px, y: py }, ds, ws * ringFlip, ang, spec.pivot)
          : place(m, { x: px, y: py }, ws * ringFlip, ds, ang + Math.PI / 2, spec.pivot);
      };

      let pose = makeAt(t, 1);
      if (!contained(pose, shape)) {
        let ok: Pose | null = null;
        for (const [dtTry, fTry] of [
          [0.03, 0.92],
          [0.06, 0.85],
          [0.04, 0.72],
          [0.08, 0.6],
          [0.12, 0.45],
        ] as const) {
          if (t + dtTry >= 0.97) continue;
          const q = makeAt(t + dtTry, fTry);
          if (contained(q, shape)) {
            ok = q;
            break;
          }
        }
        if (!ok) continue;
        pose = ok;
      }
      stack.push(pose);
      avgDepthScale += spec.third ? Math.abs(pose.sx) : Math.abs(pose.sy);
      placedInRing += 1;
    }

    const effDepth = placedInRing > 0 ? avgDepthScale / placedInRing : 0.35;
    // Advance inward strictly by `gap * effDepth` world units so inner ring cleanly hides outer belly.
    const stepT = Math.max(0.006, Math.min(0.1, (gap * effDepth * 0.95) / avgDist));
    t += stepT;
  }

  return stack;
}

/**
 * Concentric rings base layout converging onto `shape.focus` (effective for circles & large squares
 * when `concentrateCyan` is disabled).
 */
export function buildRingsBase(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  pass: number,
  budget: number,
): Pose[] {
  const { focus, radius } = shape;
  const stack: Pose[] = [];
  const phase = (pass * 0.6180339887) % 1;
  const count = Math.min(budget, Math.max(3, Math.round(Math.sqrt(budget) * [0.65, 0.9, 1.15, 0.5][pass % 4])));
  const rows = Math.max(1, Math.floor(budget / count));
  const width = (spec.third ? 0.118 : 0.081) * Math.min(1, Math.sqrt(500 / budget)) * [1, 0.85, 1.12, 0.95][Math.floor(pass / 4) % 4];
  const stretch = Math.max(0.21, Math.min(4, (2 * Math.PI) / (count * width * (8 + phase * 7))));
  const tilt = spec.third ? 0 : Math.PI / 2;
  const outer = Math.sqrt(shape.grid.total / Math.PI) * shape.grid.step;
  const end = Math.min(outer * 0.8, radius * 0.94);

  for (let i = 0; i < rows; i++) {
    const r = outer * Math.pow(Math.max(0.05, end / Math.max(0.1, outer)), (i + 0.5) / rows);
    const size = Math.min(4.95 / Math.max(1, stretch), r * width);
    for (let j = 0; j < count; j++) {
      const a = ((j + ((i * 0.381966 + phase) % 1)) * 2 * Math.PI) / count;
      const at = { x: focus.x + r * Math.cos(a), y: focus.y + r * Math.sin(a) };
      const pose = spec.third
        ? place(m, at, size, size * stretch, a + Math.PI + tilt, spec.pivot)
        : place(m, at, size * stretch, size, a + Math.PI + tilt, spec.pivot);
      if (contained(pose, shape)) stack.push(pose);
    }
  }
  return stack;
}

/**
 * Compact pocket-anchored seed trunk (zero tilt, strictly fine-verified).
 * Immediately builds a 13%–18% solid white spine inside ~55–65 layers for tight pockets
 * like `screenshotD`, giving `runPinwheelCascade` a huge launchpad instead of burning
 * 150 layers escaping a narrow orange triangle.
 */
export function buildPocketSeedTrunk(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  cap: number,
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  verifyFine: (stack: readonly Pose[]) => boolean,
  seed: number,
  towardEdge = false,
): { stack: Pose[]; eval: PinwheelVerifyResult } | null {
  const { focus, radius, polygon } = shape;
  if (cap < 1 || !polygon.length) return null;
  let polyCx = 0;
  let polyCy = 0;
  for (let i = 0; i < polygon.length; i++) {
    polyCx += polygon[i].x;
    polyCy += polygon[i].y;
  }
  polyCx /= polygon.length;
  polyCy /= polygon.length;
  let baseAng = Math.atan2(focus.y - polyCy, focus.x - polyCx);
  if (towardEdge) {
    let nearest = Infinity;
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i], b = polygon[(i + 1) % polygon.length];
      const hit = distancePointToSegmentSquared(focus.x, focus.y, a.x, a.y, b.x, b.y);
      if (hit.distSq < nearest) {
        nearest = hit.distSq;
        // The trunk grows along negative local x.
        baseAng = Math.atan2(focus.y - hit.projY, focus.x - hit.projX);
      }
    }
  }
  // Keep trunk balanced (<= 48 layers) so it reaches deep into the pocket while reserving 80%+ for wide zero-cyan slabs.
  const budget = Math.min(cap, cap <= 60 ? cap : Math.min(48, Math.max(24, Math.floor(cap * 0.24))));
  const gap = spec.baseGap;
  const dAngles = seed === 0 ? [0, 0.15, -0.15, 0.3, -0.3] : [0.22 * Math.sin(seed * 1.3), 0, -0.25, 0.25];
  const spans = [0.2, 0.28, 0.36, 0.44];
  if (shape.foci && shape.foci.length > 1) {
    const fit = 2 * radius / spec.effectiveLen;
    spans.push(fit * 0.9, fit * 0.7, fit * 0.5);
  }

  let best: { stack: Pose[]; eval: PinwheelVerifyResult } | null = null;
  for (const dA of dAngles) {
    const ang = baseAng + dA;
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    for (const sp of spans) {
      for (const flip of [1, -1] as const) {
        const st: Pose[] = [];
        let off = -radius * 0.88;
        const tip = radius * 0.08;
        let curSy = sp;
        let curV = -sp * 0.5 * flip;
        const taper = spec.third ? 0.014 : 0.001;
        for (let i = 0; i < budget; i++) {
          const sx = Math.min(4.98, curSy * 4.93, (tip - off) / 12.6);
          if (sx < curSy * 0.201 || curSy < 0.015) break;
          const at = { x: focus.x + off * c - curV * s, y: focus.y + off * s + curV * c };
          const p = spec.third
            ? place(m, at, sx, curSy * flip, ang, spec.pivot)
            : place(m, at, curSy * flip, sx, ang + Math.PI / 2, spec.pivot);
          if (!contained(p, shape)) break;
          st.push(p);
          off -= gap * sx;
          if (spec.third) {
            const deltaHalfW = curSy * (spec.effectiveLen * 0.5) * taper;
            curV += deltaHalfW * flip;
            curSy *= 1 - taper;
          } else {
            curSy *= 0.999;
          }
        }
        if (!st.length) continue;
        st.reverse();
        const cv = verifyCoarse(st);
        if (!cv) continue;
        if ((!best || cv.coveredRatio > best.eval.coveredRatio) && verifyFine(st)) {
          best = { stack: st, eval: cv };
        }
      }
    }
  }
  return best;
}

export function buildMultiPocketSeedTrunks(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  cap: number,
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  verifyFine: (stack: readonly Pose[]) => boolean,
  seed: number,
): ReturnType<typeof buildPocketSeedTrunk> {
  const pockets = shape.foci;
  if (!pockets || pockets.length < 2) return null;
  const budget = Math.floor(Math.min(cap, 72) / pockets.length);
  if (!budget) return null;
  const trunks: Pose[][] = [];
  for (const pocket of pockets) {
    const local = { ...shape, ...pocket };
    const trunk = buildPocketSeedTrunk(local, m, spec, budget, verifyCoarse, verifyFine, seed, true)
      ?? buildPocketSeedTrunk(local, m, spec, budget, verifyCoarse, verifyFine, seed);
    if (trunk) trunks.push(trunk.stack);
  }
  return mergePocketTrunks(trunks, verifyCoarse, verifyFine);
}

// Let each disconnected pocket grow its own white area before the global
// greedy search. Only the candidate generator sees the restricted mask.
export function growPocketBranches(
  shape: Shape, m: Material, spec: WhiteMaterialSpec, cap: number,
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  opts: PinwheelOptions,
) {
  const grid = shape.grid;
  const components = splitConnectedMask(grid, buildSinkMask(grid, null));
  if (components.length < 2 || !opts.verifyFine) return null;
  const budget = Math.min(32, Math.floor(cap / (2 * components.length)));
  if (budget < 8) return null;
  const trunks: Pose[][] = [];
  const pocketMask = new Uint8Array(grid.zone.length);
  for (const indices of components) {
    if (opts.abortCheck?.() || (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs)) return null;
    for (const i of indices) pocketMask[i] = 1;
    const branch = runPinwheelCascade([], null, shape, m, spec, budget, verifyCoarse, {
      ...opts, pocketMask, seedPerPocket: false, maxRounds: 2, onRound: undefined,
    });
    for (const i of indices) pocketMask[i] = 0;
    if (branch) trunks.push(branch.stack);
  }
  return mergePocketTrunks(trunks, verifyCoarse, opts.verifyFine);
}

function mergePocketTrunks(
  trunks: Pose[][],
  verifyCoarse: (stack: readonly Pose[]) => PinwheelVerifyResult | null,
  verifyFine: (stack: readonly Pose[]) => boolean,
) {
  if (trunks.length < 2) return null;
  let best: ReturnType<typeof buildPocketSeedTrunk> = null;
  for (const stack of [trunks.flat(), trunks.slice().reverse().flat()]) {
    const ev = verifyCoarse(stack);
    if (ev && verifyFine(stack) && (!best || ev.coveredRatio > best.eval.coveredRatio)) {
      best = { stack, eval: ev };
    }
  }
  return best;
}

/**
 * Zero-tilt adaptive-width rim sweep (for `!concentrateCyan` coverage mode and `royal`).
 * Binary-searches `sy` per stroke so the leading white edge spans the full local width
 * while staying strictly contained inside the target polygon.
 */
export function buildRimSweep(
  shape: Shape,
  m: Material,
  spec: WhiteMaterialSpec,
  angle: number,
  gap: number,
  budget: number,
  flip: 1 | -1,
): Pose[] {
  if (budget < 1) return [];
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const xs = shape.polygon.map((p) => p.x * c + p.y * s);
  const ys = shape.polygon.map((p) => p.y * c - p.x * s);
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  const mid = (top + bottom) * 0.5;
  const effLen = spec.third ? 20.2 : 14.5;
  const depth = spec.third ? 13.0 : 14.8;
  const leadDiv = spec.third ? 2.8 : 1.5;
  const span = Math.min(4.99, Math.max(0.05, ((bottom - top) / effLen) * 0.96));

  const stack: Pose[] = [];
  let x = left + (right - left) * 0.08;
  for (let i = 0; i < budget; i++) {
    const sx = Math.min(4.99, (right - x) / depth, (x - left) / leadDiv, span * 4.94);
    if (sx < 0.005) break;
    const maxSpan = Math.min(span, sx * 4.94);
    const project = (sy: number) =>
      spec.third
        ? place(m, { x: x * c - mid * s, y: x * s + mid * c }, sx, sy * flip, angle, spec.pivot)
        : place(m, { x: x * c - mid * s, y: x * s + mid * c }, sy * flip, sx, angle + Math.PI / 2, spec.pivot);
    let pose = project(maxSpan);
    if (!contained(pose, shape)) {
      let lo = Math.max(0.005, sx / 4.94);
      const hi = maxSpan;
      pose = project(lo);
      if (!contained(pose, shape)) {
        x += sx * gap;
        continue;
      }
      let curHi = hi;
      for (let k = 0; k < 6; k++) {
        const midS = (lo + curHi) * 0.5;
        const probe = project(midS);
        if (contained(probe, shape)) {
          lo = midS;
          pose = probe;
        } else {
          curHi = midS;
        }
      }
    }
    stack.push(pose);
    x += sx * gap;
  }
  return stack;
}

