import type { Score } from './thirdOptimize';
import type { Pose } from './types';

// Score each stroke in front-to-back order. Recheck the complete batch:
// two individually redundant strokes can be masking each other.
export async function guardWhite(stack: Pose[], budget: number, score: Score, checkpoint: () => Promise<boolean>) {
  if (!Number.isInteger(budget) || budget < 1 || stack.length > 2048) throw Error('Invalid white budget');
  let front = stack.slice().reverse();
  const measure = async (poses: Pose[]) => {
    const p = new Float32Array(poses.length * 6);
    poses.forEach((q, i) => {
      p.set([q.x, q.y, q.sx, q.sy, q.cos, q.sin], 6 * i);
    });
    const cost = new Float64Array(poses.length);
    let risk = 0;
    for (const seed of [943, 1811]) {
      const g = await score(p, poses.length, 6, seed, -1);
      for (let j = 0; j < cost.length; j++) {
        risk += g[6 * j + 2];
        cost[j] += g[6 * j + 5];
      }
    }
    return { cost, risk };
  };
  let current = await measure(front);
  const ceiling = current.risk + 0.05;
  while (front.length > budget) {
    if (!(await checkpoint())) return null;
    const remaining = front.length - budget;
    let size = Math.min(remaining, Math.max(4, Math.min(40, Math.ceil(remaining * 0.16))));
    const order = front.map((_, i) => i).sort((a, b) => current.cost[a] - current.cost[b] || b - a);
    for (;;) {
      const drop = new Set(order.slice(0, size));
      const trial = front.filter((_, i) => !drop.has(i));
      const next = await measure(trial);
      if (next.risk <= ceiling) {
        current = next;
        front = trial;
        break;
      }
      if (size <= 4) {
        // Only the back of the stack has no hidden layers underneath it.
        front = front.slice(0, -size);
        current = await measure(front);
        break;
      }
      size = Math.ceil(size / 2);
      if (!(await checkpoint())) return null;
    }
  }
  return front.reverse();
}
