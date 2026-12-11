import type { RemotePeerPresence } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import type { DragState, StageSceneState } from './types';

// Selection glow and hover use extra Pixi visuals, separate from the decoration.
export function positionPreview(scene: StageSceneState, id: string, x: number, y: number): void {
  scene.decoDisplays.get(id)?.container.position.set(x, y);
  const glow = scene.selectionDragVisualsById?.get(id);
  if (glow) {
    const center = scene.selectionDragController.position;
    glow.position.set(x - center.x, y - center.y);
  }
  if (scene.hoverHighlightDecoId === id) scene.hoverHighlightVisual?.position.set(x, y);
}

// Keep the transient positions separate from display transform keys and document data.
export function syncRemoteDrags(
  scene: StageSceneState,
  role: RoleDocument,
  peers: readonly RemotePeerPresence[],
  local: DragState | null
): void {
  const previous = scene.remoteDragPositions;
  if (!previous?.size && !peers.some(peer => peer.dragPreview)) return;
  const own = new Set(local?.selectionIds);
  const layers = new Map(role.decorations.map(layer => [layer.id, layer]));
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
    if (layer) positionPreview(scene, id, layer.x, layer.y);
  }
  for (const [id, point] of next) {
    positionPreview(scene, id, point.x, point.y);
  }
  scene.remoteDragPositions = next;
  scene.decorationHitIndex = null;
}
