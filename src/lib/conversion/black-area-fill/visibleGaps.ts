import type { FillGrid } from './types';

export interface Gap {
  /** A real uncovered point, not the (possibly covered) centroid of a curved seam. */
  x: number;
  y: number;
  angle: number;
  span: number;
  depth: number;
  area: number;
  interior: boolean;
}

/** Group holes and seams before selecting anchors. Ignore only sub-pixel edge dust
 * for visual ranking; the coverage ratio and exact mode always count every cell. */
export function visibleGaps(grid: FillGrid, covered: Uint8Array, previouslyCovered?: Uint8Array): Gap[] {
  const { width, step, maskTarget, distToOutside } = grid;
  const visited = new Uint8Array(maskTarget.length);
  const queue = new Int32Array(maskTarget.length);
  const gaps: Gap[] = [];
  const offsets = [-1, 1, -width, width];
  for (let i = 0; i < maskTarget.length; i++) {
    if (!maskTarget[i] || covered[i] || visited[i]) continue;
    queue[0] = i;
    visited[i] = 1;
    let newlyExposed = false;
    let size = 1, deepest = i, interior = true;
    let sx = 0, sy = 0, xx = 0, xy = 0, yy = 0;
    for (let k = 0; k < size; k++) {
      const j = queue[k];
      if (previouslyCovered?.[j]) newlyExposed = true;
      const x = j % width, y = Math.floor(j / width);
      sx += x; sy += y; xx += x * x; xy += x * y; yy += y * y;
      if (distToOutside[j] > distToOutside[deepest]) deepest = j;
      for (const delta of offsets) {
        const next = j + delta;
        if (!grid.maskUnion[next]) interior = false;
        if (!maskTarget[next] || covered[next] || visited[next]) continue;
        visited[next] = 1;
        queue[size++] = next;
      }
    }
    if (previouslyCovered && !newlyExposed) continue;
    const depth = distToOutside[deepest];
    const area = size * step * step;
    if (area < 0.25 || (!interior && depth <= Math.max(0.75, step * 1.01))) continue;
    xx -= sx * sx / size; xy -= sx * sy / size; yy -= sy * sy / size;
    const angle = Math.atan2(2 * xy, xx - yy) / 2;
    const span = step * Math.sqrt(12 * Math.max(xx, yy) / size + 1);
    gaps.push({
      x: grid.originX + (deepest % width + 0.5) * step,
      y: grid.originY + (Math.floor(deepest / width) + 0.5) * step,
      area, depth, angle, span, interior
    });
  }
  return gaps.sort((a, b) => Number(b.interior) - Number(a.interior) || b.area - a.area);
}
