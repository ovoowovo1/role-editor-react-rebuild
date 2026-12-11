import type { RemotePeerPresence } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import type { DragState, StageSceneState } from './types';

// Deferred Pixi synchronization can briefly lag the committed document.
const deferred = new WeakMap<RoleDocument['decorations'], Map<string, RoleDocument['decorations'][number]>>();
function previewLayers(scene: StageSceneState, role: RoleDocument) {
  if (scene.displaySync?.decorations === role.decorations) return scene.decorationsById;
  let layers = deferred.get(role.decorations);
  if (!layers) {
    layers = new Map(role.decorations.map(layer => [layer.id, layer]));
    deferred.set(role.decorations, layers);
  }
  return layers;
}

// Selection glow and hover use extra Pixi visuals, separate from the decoration.
export function positionPreview(scene: StageSceneState, id: string, x: number, y: number): void {
  scene.decoDisplays.get(id)?.container.position.set(x, y);
  const visuals = scene.peerGlowLayer?.byId.get(id);
  if (visuals) for (const visual of visuals) visual.position.set(x, y);
  if (scene.decorationHitIndex) {
    (scene.decorationHitIndex.pending ??= new Map()).set(id, { x, y });
  }
  const glow = scene.selectionDragVisualsById?.get(id);
  if (glow) {
    const center = scene.selectionDragController.position;
    glow.position.set(x - center.x, y - center.y);
  }
  if (scene.hoverHighlightDecoId === id) scene.hoverHighlightVisual?.position.set(x, y);
}

const singleDrag = new WeakMap<StageSceneState, {
  items: NonNullable<RemotePeerPresence['dragPreview']>['items'];
  layers: RoleDocument['decorations'];
  size: number;
}>();

// Keep the transient positions separate from display transform keys and document data.
export function syncRemoteDrags(
  scene: StageSceneState,
  role: RoleDocument,
  peers: readonly RemotePeerPresence[],
  local: DragState | null
): void {
  const previous = scene.remoteDragPositions;
  if (!previous?.size && !peers.some(peer => peer.dragPreview)) return;
  // The common case keeps the same immutable origins until release. Reuse
  // every point, and re-evaluate ownership whenever the inputs change.
  const drag = peers.length === 1 && !local ? peers[0].dragPreview : null;
  const last = singleDrag.get(scene);
  if (drag && previous && last?.items === drag.items && last.layers === role.decorations && previous.size === last.size) {
    for (const item of drag.items) {
      const point = previous.get(item.id);
      if (!point) continue;
      point.x = item.x + drag.dx;
      point.y = item.y + drag.dy;
      positionPreview(scene, item.id, point.x, point.y);
    }
    return;
  }
  const own = new Set(local?.selectionIds);
  const layers = previewLayers(scene, role);
  const next = new Map<string, { x: number; y: number }>();
  const active = peers.filter(peer => peer.dragPreview).sort((a, b) => (a.dragOrder ?? 0) - (b.dragOrder ?? 0));
  for (const { dragPreview: preview } of active) {
    if (!preview) continue;
    for (const { id, x, y } of preview.items) {
      if (own.has(id) || !layers.has(id)) continue;
      next.set(id, { x: x + preview.dx, y: y + preview.dy });
    }
  }
  for (const id of previous?.keys() ?? []) {
    if (own.has(id) || next.has(id)) continue;
    const layer = layers.get(id);
    if (!layer) continue;
    positionPreview(scene, id, layer.x, layer.y);
    // A fast undo can cancel the deferred commit pass. A restored preview
    // then disagrees with the cached transform even if the role reverts.
    const record = scene.decoDisplays.get(id);
    if (record && scene.displaySync && scene.displaySync.decorations !== role.decorations) {
      scene.displaySync.pending.add(id);
      record.transformKey = '';
      record.appliedDecoration = undefined;
    }
  }
  for (const [id, point] of next) {
    positionPreview(scene, id, point.x, point.y);
  }
  if (drag) singleDrag.set(scene, { items: drag.items, layers: role.decorations, size: next.size });
  else singleDrag.delete(scene);
  scene.remoteDragPositions = next;
}
