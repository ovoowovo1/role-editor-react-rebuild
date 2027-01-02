import type { RemotePeerPresence } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import { beginDragBatch, releaseDragBatch } from './dragBatch';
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
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  scene.decoDisplays.get(id)?.container.position.set(x, y);
  const visuals = scene.peerGlowLayer?.byId.get(id);
  if (visuals) for (const visual of visuals) visual.position.set(x, y);
  if (scene.decorationHitIndex) {
    if (!scene.decorationHitIndex.pending) scene.decorationHitIndex.pending = new Map();
    scene.decorationHitIndex.pending.set(id, { x, y });
  }
  const glow = scene.selectionDragVisualsById?.get(id);
  if (glow) {
    const center = scene.selectionDragController.position;
    glow.position.set(x - center.x, y - center.y);
  }
  if (scene.hoverHighlightDecoId === id) scene.hoverHighlightVisual?.position.set(x, y);
}

type Dimensions = { rotation: number; scaleX: number; scaleY: number };

function sameDimensions(a: Dimensions, b: Dimensions): boolean {
  return a.rotation === b.rotation && a.scaleX === b.scaleX && a.scaleY === b.scaleY;
}

export function applyPreviewDimensions(scene: StageSceneState, id: string, value: Dimensions): void {
  const apply = (visual?: import('pixi.js').Container | null) => {
    if (!visual) return;
    visual.rotation = (value.rotation * Math.PI) / 180;
    visual.scale.set(value.scaleX, value.scaleY);
  };
  apply(scene.decoDisplays.get(id)?.container);
  for (const visual of scene.peerGlowLayer?.byId.get(id) ?? []) apply(visual);
  apply(scene.selectionDragVisualsById?.get(id));
  if (scene.hoverHighlightDecoId === id) apply(scene.hoverHighlightVisual);
}

type ActivePeer = RemotePeerPresence & { dragPreview: NonNullable<RemotePeerPresence['dragPreview']> };
type DragPoint = { id: string; x: number; y: number; point: { x: number; y: number } };
type MotionPlan = {
  layers: RoleDocument['decorations'];
  local: DragState | null;
  size: number;
  overlaps: boolean;
  triedBatch: boolean;
  localTransformIds?: ReadonlySet<string>;
  peers: Map<
    number,
    {
      preview: ActivePeer['dragPreview'];
      order?: number;
      points: DragPoint[];
      sharedPoints?: DragPoint[];
    }
  >;
};
const plans = new WeakMap<StageSceneState, MotionPlan>();

// Keep per-client origin lists across cursor motion, spectators joining, and
// changes in which peer most recently moved an overlapping selection.
export function syncRemoteDrags(
  scene: StageSceneState,
  role: RoleDocument,
  peers: readonly RemotePeerPresence[],
  local: DragState | null,
  motionOnly = false,
  localTransformIds?: ReadonlySet<string>
): void {
  const previous = scene.remoteDragPositions;
  const previousTransforms = scene.remoteTransformPositions;
  const active = peers.filter((peer): peer is ActivePeer => !!peer.dragPreview).sort((a, b) => (a.dragOrder ?? 0) - (b.dragOrder ?? 0));
  const last = plans.get(scene);
  const reuse =
    last &&
    last.layers === role.decorations &&
    last.local === local &&
    last.localTransformIds === localTransformIds &&
    previous?.size === last.size &&
    last.peers.size === active.length &&
    active.every(({ clientId, dragPreview }) => {
      const cached = last.peers.get(clientId)?.preview;
      if (!cached || cached.items !== dragPreview.items) return false;
      // A stationary absolute transform needs no work during an unrelated
      // translation, but overlaps may change ownership of its dimensions.
      if (dragPreview.transform) return motionOnly && !last.overlaps && cached === dragPreview;
      return !cached.transform;
    });

  if (!motionOnly || !reuse) releaseDragBatch(scene);
  if (!previous?.size && !active.length) {
    plans.delete(scene);
    return;
  }
  if (last && reuse) {
    if (!motionOnly) last.triedBatch = false;
    if (
      motionOnly &&
      !last.triedBatch &&
      active.length === 1 &&
      !active[0].dragPreview.transform &&
      !local &&
      scene.displaySync?.decorations === role.decorations
    ) {
      last.triedBatch = true;
      const preview = active[0].dragPreview;
      scene.dragBatch = beginDragBatch(scene, preview);
    }
    // Even a stationary newest preview must claim its layers before older peers.
    const claimed = last.overlaps ? new Set<string>() : null;
    for (const { clientId, dragPreview, dragOrder } of claimed ? active.reverse() : active) {
      const cached = last.peers.get(clientId);
      if (!cached) continue;
      const stationary = motionOnly && cached.preview === dragPreview;
      if (!claimed && stationary && dragOrder === cached.order) continue;
      // Unchanged private points cannot have moved. Shared points still need
      // to claim ownership, even when this preview's own offset is unchanged.
      const points = claimed && stationary ? (cached.sharedPoints ?? cached.points) : cached.points;
      cached.preview = dragPreview;
      cached.order = dragOrder;
      scene.dragBatch?.move(dragPreview);
      for (const { id, x, y, point } of points) {
        const nextX = x + dragPreview.dx;
        const nextY = y + dragPreview.dy;
        if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) continue;
        if (claimed) {
          if (claimed.has(id)) continue;
          claimed.add(id);
          if (motionOnly && point.x === nextX && point.y === nextY) continue;
        }
        point.x = nextX;
        point.y = nextY;
        if (!scene.dragBatch?.moving) positionPreview(scene, id, point.x, point.y);
        else {
          if (scene.decorationHitIndex) {
            if (!scene.decorationHitIndex.pending) scene.decorationHitIndex.pending = new Map();
            scene.decorationHitIndex.pending.set(id, point);
          }
          if (scene.hoverHighlightDecoId === id) scene.hoverHighlightVisual?.position.copyFrom(point);
        }
      }
    }
    return;
  }

  const own = new Set(local?.selectionIds);
  for (const id of localTransformIds ?? []) own.add(id);
  const layers = previewLayers(scene, role);
  const next = new Map<string, { x: number; y: number }>();
  const transforms = new Map<string, Dimensions>();
  let sharedIds: Set<string> | undefined;
  const plan: MotionPlan = {
    layers: role.decorations,
    local,
    localTransformIds,
    size: 0,
    overlaps: false,
    triedBatch: false,
    peers: new Map()
  };
  for (const { clientId, dragPreview: preview, dragOrder } of active) {
    const points = [];
    for (const { id, x, y, rotation, scaleX, scaleY } of preview.items) {
      if (own.has(id) || !layers.has(id)) continue;
      const nextX = x + preview.dx;
      const nextY = y + preview.dy;
      if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) continue;
      const existing = next.get(id);
      if (existing) {
        if (!sharedIds) sharedIds = new Set();
        sharedIds.add(id);
      }
      const point = existing ?? { x: 0, y: 0 };
      point.x = nextX;
      point.y = nextY;
      next.set(id, point);
      if (preview.transform && rotation !== undefined && scaleX !== undefined && scaleY !== undefined) {
        transforms.set(id, { rotation, scaleX, scaleY });
      } else transforms.delete(id);
      points.push({ id, x, y, point });
    }
    plan.peers.set(clientId, { preview, order: dragOrder, points });
  }
  if (sharedIds) {
    plan.overlaps = true;
    if (sharedIds.size < next.size) {
      for (const cached of plan.peers.values()) {
        cached.sharedPoints = cached.points.filter(({ id }) => sharedIds.has(id));
      }
    }
  }
  for (const [id, previousValue] of previousTransforms ?? []) {
    const layer = layers.get(id);
    if (!transforms.has(id) && layer && !sameDimensions(previousValue, layer)) {
      scene.decorationHitIndex = null;
      applyPreviewDimensions(scene, id, layer);
    }
  }
  for (const [id, value] of transforms) {
    const layer = layers.get(id);
    if (!layer) continue;
    const previousValue = previousTransforms?.get(id) ?? layer;
    const changed = !sameDimensions(previousValue, value);
    if (changed) scene.decorationHitIndex = null;
    // A role/display sync can overwrite a peer's active rotation or scale.
    if (changed || (!motionOnly && !sameDimensions(layer, value))) {
      applyPreviewDimensions(scene, id, value);
    }
  }
  for (const id of previous?.keys() ?? []) {
    if (next.has(id) || (own.has(id) && !localTransformIds?.has(id))) continue;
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
  plan.size = next.size;
  if (active.length) plans.set(scene, plan);
  else plans.delete(scene);
  scene.remoteDragPositions = next;
  scene.remoteTransformPositions = transforms.size ? transforms : undefined;
}
