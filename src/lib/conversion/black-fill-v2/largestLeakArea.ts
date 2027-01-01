/** Consume an 8-connected leak mask. Tile callers supply sparse seed indices. */
export function largestLeakArea(
  pending: Uint8Array,
  width: number,
  step: number,
  tiles?: readonly { leakIndices: readonly number[] }[],
  stopAt = Infinity
): number {
  let largest = 0;
  function visit(seed: number) {
    if (!pending[seed]) return;
    const queue = [seed];
    pending[seed] = 0;
    for (let j = 0; j < queue.length; j++) {
      const k = queue[j];
      const x = k % width;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const n = k + dy * width + dx;
          if (!pending[n]) continue;
          pending[n] = 0;
          queue.push(n);
        }
      }
    }
    largest = Math.max(largest, queue.length * step * step);
  }
  if (tiles) {
    for (const tile of tiles) {
      for (const i of tile.leakIndices) {
        visit(i);
        if (largest >= stopAt) return largest;
      }
    }
  } else {
    for (let i = 0; i < pending.length; i++) visit(i);
  }
  return largest;
}
