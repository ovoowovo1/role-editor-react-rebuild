import { toWorld } from './compositor';
import { poseKey } from './edgeBands';
import type { Checked } from './precision';
import type { Pose } from './types';

type Stage = 'dedupe' | 'buried' | 'chunk' | 'idle';

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function poseBounds(p: Pose): Box {
  const m = p.m;
  const c = toWorld(p, { x: m.originX + m.width / 2, y: m.originY + m.height / 2 });
  const w = (m.width + 1) * Math.abs(p.sx) / 2;
  const h = (m.height + 1) * Math.abs(p.sy) / 2;
  const rx = Math.abs(p.cos) * w + Math.abs(p.sin) * h;
  const ry = Math.abs(p.sin) * w + Math.abs(p.cos) * h;
  return { left: c.x - rx, right: c.x + rx, top: c.y - ry, bottom: c.y + ry };
}

function collectDuplicates(stack: readonly Pose[]): Pose[] {
  const seen = new Set<string>();
  const dups: Pose[] = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    const p = stack[i];
    const key = poseKey(p);
    if (seen.has(key)) dups.push(p);
    else seen.add(key);
  }
  return dups;
}

function collectBuriedCandidates(stack: readonly Pose[]): Pose[] {
  const largeBoxes: Box[] = [];
  const microBuckets = new Set<string>();
  const candidates: Pose[] = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    const p = stack[i];
    const minScale = Math.min(Math.abs(p.sx), Math.abs(p.sy));
    const b = poseBounds(p);
    if (minScale <= 0.005) {
      const fullyInsideLarge = largeBoxes.some(
        (lb) => lb.left <= b.left && lb.right >= b.right && lb.top <= b.top && lb.bottom >= b.bottom
      );
      if (fullyInsideLarge) {
        candidates.push(p);
        continue;
      }
      const bucket = `${p.m.part.code}|${Math.floor(p.x / 0.05)}|${Math.floor(p.y / 0.05)}`;
      if (microBuckets.has(bucket)) {
        candidates.push(p);
      } else {
        microBuckets.add(bucket);
      }
    } else if (minScale >= 0.05) {
      largeBoxes.push(b);
    }
  }
  return candidates;
}

function buildChunkQueue(stack: readonly Pose[], microSize: number, generalSize: number): Pose[][] {
  const tier0: Pose[] = [];
  const tier1: Pose[] = [];
  const tier2: Pose[] = [];
  for (const p of stack) {
    const s = Math.min(Math.abs(p.sx), Math.abs(p.sy));
    if (s <= 0.002) tier0.push(p);
    else if (s <= 0.01) tier1.push(p);
    else tier2.push(p);
  }
  const chunks: Pose[][] = [];
  const pushTier = (list: Pose[], size: number) => {
    for (let i = 0; i < list.length; i += size) {
      chunks.push(list.slice(i, i + size));
    }
  };
  // Stack pops from the end, so push lower-priority tiers first and tier0 last.
  pushTier(tier2, generalSize);
  pushTier(tier1, microSize);
  pushTier(tier0, microSize);
  return chunks;
}

export function createCompactor() {
  let stage: Stage = 'dedupe';
  let initialized = false;
  let queue: Pose[][] = [];
  let pending: Pose[] | undefined;
  let pendingBase: Pose[] | undefined;
  let proposeWins = 0;

  const ensureQueue = (stack: readonly Pose[]): boolean => {
    while (queue.length === 0) {
      if (stage === 'dedupe') {
        if (!initialized) {
          initialized = true;
          const dups = collectDuplicates(stack);
          if (dups.length > 0) {
            queue.push(dups);
            return true;
          }
        }
        stage = 'buried';
        const buried = collectBuriedCandidates(stack);
        if (buried.length > 0) {
          for (let i = 0; i < buried.length; i += 64) {
            queue.push(buried.slice(i, i + 64));
          }
          return true;
        }
      } else if (stage === 'buried') {
        stage = 'chunk';
        const chunks = buildChunkQueue(stack, 64, 32);
        if (chunks.length > 0) {
          queue = chunks;
          return true;
        }
      } else if (stage === 'chunk') {
        stage = 'idle';
        return false;
      } else {
        return false;
      }
    }
    return true;
  };

  return {
    getStage(): Stage {
      return stage;
    },
    onAccepted(_checked: Checked, viaPropose: boolean) {
      pending = undefined;
      pendingBase = undefined;
      if (viaPropose) {
        proposeWins++;
        if (proposeWins >= 16) {
          proposeWins = 0;
          stage = 'chunk';
          queue = buildChunkQueue(_checked.stack, 16, 16);
        }
      }
    },
    next(current: Checked): Pose[] | null {
      const stack = current.stack;
      if (stack.length <= 1) return null;

      // If previous removal batch failed (stack reference unchanged), binary-split it.
      if (pending && pendingBase === stack && pending.length > 1) {
        const mid = Math.ceil(pending.length / 2);
        queue.push(pending.slice(mid), pending.slice(0, mid));
      }
      pending = undefined;
      pendingBase = undefined;

      const stackSet = new Set<Pose>(stack);
      while (ensureQueue(stack)) {
        const chunk = queue.pop()!;
        const removeCounts = new Map<Pose, number>();
        let presentCount = 0;
        for (const p of chunk) {
          if (stackSet.has(p)) {
            removeCounts.set(p, (removeCounts.get(p) ?? 0) + 1);
            presentCount++;
          }
        }
        if (presentCount === 0) continue;
        // Keep at least one layer in the stack.
        if (presentCount >= stack.length) {
          if (chunk.length > 1) {
            const mid = Math.ceil(chunk.length / 2);
            queue.push(chunk.slice(mid), chunk.slice(0, mid));
          }
          continue;
        }
        const out: Pose[] = [];
        const removed: Pose[] = [];
        for (let i = 0; i < stack.length; i++) {
          const p = stack[i];
          const remaining = removeCounts.get(p) ?? 0;
          if (remaining > 0) {
            removeCounts.set(p, remaining - 1);
            removed.push(p);
          } else {
            out.push(p);
          }
        }
        if (out.length === stack.length || out.length === 0) continue;
        pending = removed;
        pendingBase = stack;
        return out;
      }

      return null;
    }
  };
}
