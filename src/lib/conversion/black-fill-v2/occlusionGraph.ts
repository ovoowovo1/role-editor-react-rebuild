import { growStroke } from './beamSearch';
import { contained, place, toWorld } from './compositor';
import { closingBases, randomSource } from './layoutGenerator';
import { contract, edgeMask, flatten, innerMask, pop, type Stamp, stamp } from './occlusionPlanner';
import type { Checkpoint, Material, Pose, Shape } from './types';

export type Ranker = (features: number[]) => number;
export interface Link {
  gain: number;
  debt: number;
  paid: number;
  boundary: number;
}

export function link(s: Stamp, mask: Int32Array, edge: Int32Array): Link {
  let gain = 0,
    debt = 0,
    paid = 0,
    boundary = 0;
  for (let k = 0; k < s.words.length; k++) {
    const i = s.words[k],
      free = ~mask[i],
      fresh = s.solid[k] & free;
    gain += pop(fresh);
    boundary += pop(fresh & edge[i]);
    debt += pop(s.tint[k] & free);
    paid += pop(s.tint[k] & mask[i]);
  }
  return { gain, debt, paid, boundary };
}

export function features(s: Stamp, l: Link, room: number, total: number) {
  const a = Math.max(1, s.area);
  return [
    l.gain / total,
    l.gain / a,
    l.paid / a,
    l.boundary / a,
    s.inward,
    s.pose.m.ratio,
    Math.abs(Math.log(Math.abs(s.pose.sx / s.pose.sy))),
    room / 25,
    a / total
  ];
}

// Reverse hyperedges: multiple parents can jointly pay a tint mask.
// The first reachable wave is a lower bound, not a promise that all
// parents fit. Each actual branch checks its own accumulated mask.
export async function depths(nodes: Stamp[], terminal: Int32Array, room: number, tick: Checkpoint) {
  const depth = new Uint16Array(nodes.length),
    cover = terminal.slice();
  for (let level = 1; level <= room; level++) {
    const next = cover.slice();
    let changed = false;
    outer: for (let i = 0; i < nodes.length; i++) {
      if (depth[i]) continue;
      const s = nodes[i];
      for (let k = 0; k < s.words.length; k++) if (s.tint[k] & ~cover[s.words[k]]) continue outer;
      depth[i] = level;
      changed = true;
      for (let k = 0; k < s.words.length; k++) next[s.words[k]] |= s.solid[k];
    }
    if (!changed) break;
    cover.set(next);
    const pause = tick('occlude', nodes.length);
    if (pause) await pause;
  }
  return depth;
}

interface Path {
  mask: Int32Array;
  stack: Pose[];
  score: number;
}
type Inspect = (stack: Pose[]) => Promise<boolean>;

// Generate bridges for narrow turns where the static dictionary has no
// compatible neighbour. The core stays inside the upper stroke.
function bridges(path: Path, shape: Shape, threshold: number, random: () => number) {
  const extra: Stamp[] = [];
  for (const p of path.stack.slice(0, 3)) {
    const c = toWorld(p, p.m.core);
    for (let i = 0; i < 80; i++) {
      const f = 0.65 + random() * 0.65,
        rotation = (random() - 0.5) * 0.85;
      const x = (random() - 0.5) * p.sx * Math.sqrt(p.m.area) * 0.54;
      const y = (random() - 0.5) * p.sy * Math.sqrt(p.m.area) * 0.54;
      const q = place(
        p.m,
        { x: c.x + x * p.cos - y * p.sin, y: c.y + x * p.sin + y * p.cos },
        p.sx * f,
        p.sy * (0.67 + random() * 0.63),
        (p.deg * Math.PI) / 180 + rotation
      );
      if (contained(q, shape)) extra.push(stamp(q, shape, threshold));
    }
  }
  return extra;
}

export async function graphSearch(
  shape: Shape,
  pool: Material[],
  poses: Pose[],
  closing: Pose[],
  threshold: number,
  limit: number,
  pass: number,
  tick: Checkpoint,
  inspect: Inspect,
  ranker?: Ranker
) {
  const roots = [closing],
    edge = edgeMask(shape),
    random = randomSource(9317 + pass);
  for (const m of pool.slice(0, 3)) {
    const bases = closingBases(shape, m, 0.113 * pass);
    for (const base of bases.slice(0, 3)) {
      const seq = contract(base, shape);
      if (seq.length < limit && (await inspect(seq))) {
        roots.push(seq);
        break;
      }
    }
  }
  const nodes: Stamp[] = [];
  for (const p of poses) {
    const s = stamp(p, shape, threshold);
    if (s.area >= 3) nodes.push(s);
    const pause = tick('layout');
    if (pause) await pause;
  }
  for (const root of roots) {
    const terminal = innerMask(root, shape, threshold);
    const remaining = limit - root.length;
    if (remaining <= 0) continue;
    const distance = await depths(nodes, terminal, remaining, tick);
    const candidates = nodes.filter((_, i) => distance[i] !== 0);
    let beam: Path[] = [{ mask: terminal, stack: root, score: 0 }];
    for (let step = 0; step < remaining && beam.length; step++) {
      const next: Path[] = [],
        seen = new Set<number>();
      for (const path of beam) {
        // Retain a separate frontier per angular sector (fixed 9-slot array instead of Map).
        // sector index from Math.floor(4*atan2/PI) is in [-4, 4] -> offset by +4 => [0..8].
        const sectorStamps: (Stamp | undefined)[] = [undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined];
        const sectorScores: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
        const consider = (s: Stamp) => {
          const l = link(s, path.mask, edge);
          if (l.debt || l.gain < 2) return;
          const p = toWorld(s.pose, s.pose.m.core);
          const sector = Math.floor((4 * Math.atan2(p.y - shape.focus.y, p.x - shape.focus.x)) / Math.PI) + 4;
          let score = l.gain + 0.45 * l.boundary;
          if (ranker) score *= ranker(features(s, l, remaining - step, shape.grid.total));
          if (score > sectorScores[sector]) {
            sectorScores[sector] = score;
            sectorStamps[sector] = s;
          }
        };
        for (const s of candidates) consider(s);
        for (const s of bridges(path, shape, threshold, random)) consider(s);
        const ranked: Array<{ s: Stamp; score: number }> = [];
        for (let si = 0; si < 9; si++) {
          const st = sectorStamps[si];
          if (st) ranked.push({ s: st, score: sectorScores[si] });
        }
        ranked.sort((a, b) => b.score - a.score);
        for (const { s } of ranked.slice(0, 3)) {
          const grown = growStroke(s.pose, path.mask, shape, threshold);
          for (const q of [grown, s]) {
            const l = link(q, path.mask, edge);
            if (l.debt || !l.gain) continue;
            const mask = flatten(path.mask, q);
            let key = 0;
            for (const w of mask) key = Math.imul(key ^ w, 16777619);
            if (seen.has(key)) continue;
            seen.add(key);
            next.push({ mask, stack: [q.pose, ...path.stack], score: path.score + l.gain + 0.45 * l.boundary });
          }
          const pause = tick('occlude', 1);
          if (pause) await pause;
        }
        const pause = tick('occlude', candidates.length);
        if (pause) await pause;
      }
      beam = next.sort((a, b) => b.score - a.score).slice(0, 4);
      if (beam.length && (step % 4 === 3 || step === remaining - 1)) await inspect(beam[0].stack);
    }
    for (const p of beam.slice(1)) await inspect(p.stack);
  }
}
