import type { DecorationLayer, RoleDocument } from '../../../types/role';
import { type InsertDraftSettings, insertIndexForVirtualLength, settingsForScope } from '../../editor/editorInsertSettings';
import { descendantLayerIdsFromIndex, groupById } from '../../editor/groupTree';
import { normalizeLayerOrder } from '../../editor/layerOrdering';
import { rasterizeOptionToRgba } from '../decorationRaster';
import { footprint } from './compositor';
import type { Checkpoint, FillRequest, Grid, Sprite } from './types';

/** Only visible decorations underneath the insertion point can show through.
 * A replaced group must not contribute its own old black pixels. */
export function decorationsBelow(role: RoleDocument, settings: InsertDraftSettings, replace: string | null) {
  const groups = role.groups ?? [];
  const removed = replace ? new Set(descendantLayerIdsFromIndex(groupById(groups), replace)) : undefined;
  const order = normalizeLayerOrder(role.layerOrder, role.decorations);
  const first = removed?.size ? order.findIndex(id => removed.has(id)) : -1;
  const index =
    first >= 0
      ? first
      : replace && groups.some(group => group.id === replace)
        ? 0
        : insertIndexForVirtualLength(order.length, settingsForScope(settings, settings.scopes.mergeBatch));
  if (index >= order.length) return [];
  // A group toggle updates its member flags, but individual layers can be
  // shown again independently. The canvas uses each layer's visibility,
  // not the group's last toggle; sample the same visible composition.
  // Keep the ID membership check for legacy duplicate IDs across the anchor.
  const below = index > 0 ? new Set(order.slice(index)) : undefined;
  const byId = new Map(role.decorations.map(d => [d.id, d]));
  const result: DecorationLayer[] = [];
  for (const id of order) {
    if ((below && !below.has(id)) || removed?.has(id)) continue;
    const d = byId.get(id);
    if (d?.visible && d.opacity > 0) result.push(d);
  }
  return result;
}

/** Premultiplied colour contrast that will remain at each sample if a proposed
 * black stack is transparent. This is not permission to paint outside target. */
type BackdropRequest = Pick<FillRequest, 'underlay' | 'parts' | 'atlas'>;

export function createBackdropSampler(request: BackdropRequest, sparseTiles = false): (g: Grid, tick: Checkpoint) => Promise<Float32Array | undefined> {
  if (!request.underlay?.length) return async () => undefined;
  const layers = request.underlay.slice().reverse();
  const options = new Map(request.parts.map(p => [p.code, p]));
  const cache = new Map<string, Sprite | null>();
  return async (g: Grid, tick: Checkpoint): Promise<Float32Array | undefined> => {
    let rgba = sparseTiles ? undefined : new Float32Array(g.zone.length * 4);
    for (const d of layers) {
      const option = options.get(d.code);
      if (!option || !d.scaleX || !d.scaleY || !d.visible) continue;
      let m = cache.get(d.code);
      if (m === undefined) {
        m = rasterizeOptionToRgba(option, request.atlas) ?? null;
        cache.set(d.code, m);
      }
      if (!m) continue;
      const theta = (d.rotation * Math.PI) / 180;
      footprint({ m, x: d.x, y: d.y, sx: d.scaleX, sy: d.scaleY, cos: Math.cos(theta), sin: Math.sin(theta), deg: d.rotation }, g, (i, c) => {
        rgba ??= new Float32Array(g.zone.length * 4);
        const a = (c[3] * d.opacity) / 255;
        for (let k = 0; k < 3; k++) rgba[4 * i + k] = rgba[4 * i + k] * (1 - a) + a * c[k];
        rgba[4 * i + 3] = rgba[4 * i + 3] * (1 - a) + 255 * a;
      });
      const pause = tick('analyze');
      if (pause) await pause;
    }
    return rgba;
  };
}

export function backdropPixels(request: BackdropRequest, g: Grid, tick: Checkpoint) {
  return createBackdropSampler(request)(g, tick);
}

export async function backdrop(request: FillRequest, g: Grid, tick: Checkpoint) {
  const rgba = await backdropPixels(request, g, tick);
  if (!rgba) return undefined;
  const contrast = new Float32Array(g.zone.length);
  for (let i = 0; i < contrast.length; i++)
    if (g.zone[i] === 1) {
      const r = rgba[i * 4],
        green = rgba[i * 4 + 1],
        b = rgba[i * 4 + 2];
      const hi = Math.max(r, green, b),
        lo = Math.min(r, green, b);
      contrast[i] = Math.max(hi - lo, hi - request.options.blackThreshold, 0) / 255;
    }
  return contrast;
}
