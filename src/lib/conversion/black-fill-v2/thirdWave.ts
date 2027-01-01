import { composite, contained, place, sample, toWorld } from './compositor';
import type { Grid, Material, Pose, Shape } from './types';
import { getBlackFillWasmSync } from './wasmKernel';

// Third 45 has a narrow white lip sloping across its left side. Walk outward
// from opaque paint, putting each new stroke UNDER everything placed so far.
// This is a proposal only. The exact 8x verifier must approve the full stack.
export async function growThirdWave(
  shape: Shape,
  grid: Grid,
  material: Material,
  stack: Pose[],
  minScale: number,
  cap: number,
  checkpoint: (round: number) => Promise<boolean>,
  phase = 0,
  backend?: import('./thirdGpu').ThirdBackend
): Promise<Pose[] | null> {
  if (material.part.code !== 'third_deco_45' || stack.length >= cap || !grid.total) return null;
  const { width, height, step, zone } = grid;
  const scale = Math.ceil(Math.max(minScale, 0.05) * 10000) / 10000;
  const size = scale / step;
  // Far from a corner the long lip can replace many minimum-size strokes.
  // Narrow the footprint and spacing together as the gaps close.
  const stages = [
    { until: 20, across: 13, along: 3.2, spacing: 19 },
    { until: 46, across: 8, along: 2, spacing: 12 },
    { until: 76, across: 5, along: 1.35, spacing: 8 },
    { until: 116, across: 3, along: 1, spacing: 6 },
    { until: 134, across: 1.8, along: 1, spacing: 6 },
    { until: Infinity, across: 1, along: 1, spacing: 6 }
  ];
  const rays = Array.from({ length: 40 }, (_, i) => [Math.cos((i * Math.PI) / 20), Math.sin((i * Math.PI) / 20)]);
  const depths = [-0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25];
  const lip = { x: -5.5, y: 0 };
  if (backend?.available && stack.length <= 2048 && zone.length <= 16000000) {
    const accelerated = await backend.dispatch(async device => {
      const wave = device.wave(grid, material, rays);
      const added: Pose[] = [];
      await wave.advance(stack, true);
      let lastGain = 0;
      for (let round = 0; round < 2000 && round - lastGain < 120; round++) {
        if (!(await checkpoint(round))) return { trial: null };
        const { across, along, spacing } = stages.find(s => round < s.until)!;
        const bin = Math.ceil(spacing * size);
        const { remaining, anchors } = await wave.boundary(size, bin, (round * 11) % bin);
        if (!anchors.length || remaining < grid.total * 0.0093) break;
        if (round % 2) anchors.reverse();
        const turn = round + phase;
        const offset = round < 350 && turn % 4 !== 3 ? [0, 0.035, -0.035, 0.08, -0.08][turn % 5] : 1.65 * Math.sin(2.39996 * turn);
        const proposals = anchors.flatMap(({ i, angle }) => {
          const x = i % width,
            y = (i - x) / width,
            normal = angle + offset;
          return depths.map(d =>
            place(
              material,
              {
                x: grid.x + (x + 0.5) * step + d * scale * across * Math.cos(normal),
                y: grid.y + (y + 0.5) * step + d * scale * across * Math.sin(normal)
              },
              scale * across,
              scale * along,
              normal + Math.atan((0.161 * across) / along),
              lip
            )
          );
        });
        const gains = await wave.measure(proposals);
        const batch: Pose[] = [];
        // Anchors in adjacent bins can be almost coincident. Defer nearby
        // strokes until the next opacity update so they don't claim the same lip.
        const chosen: number[] = [];
        const min = remaining > grid.total * 0.019 ? Math.max(140, (165 * scale * across) / 0.15) : 85;
        for (let j = 0; j < anchors.length && added.length + batch.length + stack.length < cap; j++) {
          const idx = anchors[j].i;
          if (chosen.some(i => Math.hypot((i % width) - (idx % width), Math.floor(i / width) - Math.floor(idx / width)) < bin)) continue;
          for (let k = j * depths.length; k < (j + 1) * depths.length; k++) {
            if (gains[k] < 255 * min || !contained(proposals[k], shape)) continue;
            chosen.push(idx);
            batch.push(proposals[k]);
            break;
          }
        }
        if (batch.length) {
          lastGain = round;
          added.push(...batch);
          if (added.length + stack.length >= cap) break;
          await wave.advance(batch, false);
        }
      }
      return { trial: added.length ? added.reverse().concat(stack) : null };
    });
    if (accelerated) return accelerated.trial;
  }
  const radiusFor = (sx: number, sy: number) => Math.ceil(Math.hypot((material.width + 1) * sx, (material.height + 1) * sy) / step / 2) + 2;
  const maxRadius = radiusFor(stages[0].across * scale, stages[0].along * scale);
  const origin = { x: material.originX + material.width / 2, y: material.originY + material.height / 2 };
  const wasm = getBlackFillWasmSync();
  const rgba = new Uint8Array(zone.length * 4);
  for (let start = 0; start < stack.length; start += 256) {
    if (!(await checkpoint(0))) return null;
    const batch = stack.slice(start, start + 256);
    if (wasm) wasm.composite(batch, grid, rgba);
    else composite(batch, grid, rgba);
  }

  // A nearly opaque but tinted sample can still turn cyan when backed by
  // more paint. Reserve a margin for it instead of treating it as a sink.
  // Proposal threshold only. The exact verifier still requires alpha >= 245 for white coverage.
  const anchorAlpha = 240;
  const opacity = new Uint8Array(zone.length);
  const active = new Int32Array(grid.total);
  let remaining = 0;
  for (let i = 0; i < zone.length; i++) {
    const alpha = rgba[4 * i + 3];
    opacity[i] = zone[i] === 2 ? 255 : alpha >= anchorAlpha && alpha * rgba[4 * i] < 237 * 255 ? 239 : alpha;
    if (zone[i] === 1 && opacity[i] < anchorAlpha) active[remaining++] = i;
  }

  const added: Pose[] = [];
  const pixel = new Float64Array(4);
  const indices = new Int32Array(Math.min(zone.length, (2 * maxRadius + 1) ** 2));
  const values = new Uint8Array(indices.length);
  // Test a sparse lattice first. A single visible body texel invalidates
  // the placement; positive candidates still visit every sample below.
  function attempt(p: Pose) {
    const stride = Math.max(3, Math.floor((p.sx / step) * 1.35));
    const radius = radiusFor(p.sx, p.sy);
    const center = toWorld(p, origin);
    const cx = Math.floor((center.x - grid.x) / step),
      cy = Math.floor((center.y - grid.y) / step);
    const x0 = Math.max(0, cx - radius),
      x1 = Math.min(width, cx + radius + 1);
    const y1 = Math.min(height, cy + radius + 1);
    for (let y = Math.max(0, cy - radius); y < y1; y += stride) {
      const dy = grid.y + (y + 0.5) * step - p.y;
      for (let x = x0; x < x1; x += stride) {
        const i = y * width + x;
        if (opacity[i] >= anchorAlpha) continue;
        const dx = grid.x + (x + 0.5) * step - p.x;
        sample(material, (dx * p.cos + dy * p.sin) / p.sx - material.originX - 0.5, (dy * p.cos - dx * p.sin) / p.sy - material.originY - 0.5, pixel);
        if (pixel[3] > 1.02 && (!zone[i] || pixel[0] < 239 || (rgba[4 * i + 3] && rgba[4 * i] < 239))) return false;
      }
    }
    let count = 0,
      gain = 0;
    // Intersect each row with both axes of the rotated bilinear footprint.
    const rx = ((material.width + 1) * p.sx) / (2 * Math.abs(p.cos));
    const ry = ((material.height + 1) * p.sy) / (2 * Math.abs(p.sin));
    for (let y = Math.max(0, cy - radius); y < y1; y++) {
      const dy = grid.y + (y + 0.5) * step - p.y;
      const mx = p.cos ? (origin.x * p.sx - dy * p.sin) / p.cos : 0;
      const my = p.sin ? (dy * p.cos - origin.y * p.sy) / p.sin : 0;
      const left = Math.max(x0, Math.floor((p.x - grid.x + Math.max(mx - rx, my - ry)) / step) - 1);
      const right = Math.min(x1, Math.ceil((p.x - grid.x + Math.min(mx + rx, my + ry)) / step) + 1);
      for (let x = left; x < right; x++) {
        const i = y * width + x;
        if (opacity[i] >= anchorAlpha) continue;
        const dx = grid.x + (x + 0.5) * step - p.x;
        sample(material, (dx * p.cos + dy * p.sin) / p.sx - material.originX - 0.5, (dy * p.cos - dx * p.sin) / p.sy - material.originY - 0.5, pixel);
        if (pixel[3] <= 1.02) continue;
        if (!zone[i] || pixel[0] < 239) return false;
        // Even white underpaint can change the rounding of the upper paint
        // by one level at an existing colour boundary.
        if (rgba[4 * i + 3] && rgba[4 * i] < 239) return false;
        const diff = Math.floor((pixel[3] * (255 - opacity[i])) / 255);
        if (diff > 0) {
          indices[count] = i;
          values[count++] = opacity[i] + diff;
          gain += diff;
        }
      }
    }
    // Require proportionally more new opacity from broad strokes. Reserve
    // small repairs for the last stretch, where only narrow gaps remain.
    const minGain = remaining > grid.total * 0.019 ? Math.max(140, (165 * p.sx) / 0.15) : 85;
    if (gain < 255 * minGain || !contained(p, shape)) return false;
    for (let k = 0; k < count; k++) opacity[indices[k]] = values[k];
    added.push(p);
    return true;
  }

  let lastYield = performance.now();
  let lastGain = 0;
  for (let round = 0; round < 2000 && round - lastGain < 120; round++) {
    const { across, along, spacing } = stages.find(s => round < s.until)!;
    const bin = Math.ceil(spacing * size),
      columns = Math.ceil(width / bin) + 1;
    // Opacity only increases. Retain the still-open cells in raster order.
    const anchors: number[] = [];
    const used = new Set<number>();
    const shift = (round * 11) % bin;
    let n = 0;
    for (let j = 0; j < remaining; j++) {
      const i = active[j];
      if (opacity[i] >= anchorAlpha) continue;
      active[n++] = i;
      if (opacity[i - 1] < anchorAlpha && opacity[i + 1] < anchorAlpha && opacity[i + width] < anchorAlpha && opacity[i - width] < anchorAlpha) continue;
      const key = Math.floor(((i % width) + shift) / bin) + columns * Math.floor((Math.floor(i / width) + shift) / bin);
      if (!used.has(key)) {
        used.add(key);
        anchors.push(i);
      }
    }
    remaining = n;
    if (!anchors.length || remaining < grid.total * 0.0093) break;
    if (round % 2) anchors.reverse();
    // Try the local normal first, then explore oblique approaches to notches
    // and corners where the normal points the coloured body into another gap.
    const turn = round + phase;
    const offset = round < 350 && turn % 4 !== 3 ? [0, 0.035, -0.035, 0.08, -0.08][turn % 5] : 1.65 * Math.sin(2.39996 * turn);
    const normalAt = (i: number) => {
      const x = i % width,
        y = (i - x) / width;
      let dx = 0,
        dy = 0;
      for (const [u, v] of rays)
        for (const r of [5, 9, 12]) {
          const xx = x + Math.round(u * r * size),
            yy = y + Math.round(v * r * size);
          if (xx >= 0 && xx < width && yy >= 0 && yy < height && opacity[yy * width + xx] >= anchorAlpha) {
            dx += u;
            dy += v;
          }
        }
      return Math.atan2(dy, dx) + offset;
    };
    const atDepth = (i: number, normal: number, depth: number) => {
      const x = i % width,
        y = (i - x) / width;
      const cos = Math.cos(normal),
        sin = Math.sin(normal);
      return place(
        material,
        {
          x: grid.x + (x + 0.5) * step + depth * scale * across * cos,
          y: grid.y + (y + 0.5) * step + depth * scale * across * sin
        },
        scale * across,
        scale * along,
        normal + Math.atan((0.161 * across) / along),
        lip
      );
    };
    for (let k = 0; k < anchors.length; k++) {
      if (performance.now() - lastYield > 60) {
        if (!(await checkpoint(round))) return null;
        lastYield = performance.now();
      }
      const i = anchors[k];
      if (opacity[i] >= anchorAlpha) continue;
      const normal = normalAt(i);
      for (let h = 0; h < depths.length; h++) {
        const pose = atDepth(i, normal, depths[h]);
        if (attempt(pose)) {
          lastGain = round;
          break;
        }
      }
      if (added.length + stack.length >= cap) break;
    }
    if (added.length + stack.length >= cap) break;
  }
  return added.length ? added.reverse().concat(stack) : null;
}
