import type { RoleDocument } from '../../types/role';
import { createHeadOccluder, hitTestDecorationAt } from './decorationHitIndex';
import { ensureDecorationHitIndex, resolveHoveredDecoration } from './sceneSync';
import { syncHoverHighlight } from './selectionControllerSync';
import type { StagePointerPosition, StageRuntimeRefs, StageSceneState } from './types';

const HIT_TOLERANCE_SCREEN_PX = 4.5;
const SELECTED_GLOW_PAD_SCREEN_PX = 4;

const selectedIdsSetCache = new WeakMap<readonly string[], ReadonlySet<string>>();

function getSelectedIdsSet(selectedIds: readonly string[]): ReadonlySet<string> {
  let cached = selectedIdsSetCache.get(selectedIds);
  if (!cached) {
    cached = new Set(selectedIds);
    selectedIdsSetCache.set(selectedIds, cached);
  }
  return cached;
}

export function hitTestStageDecoration(
  scene: StageSceneState,
  role: RoleDocument,
  global: StagePointerPosition,
  selectedIds?: readonly string[],
  excludedIds?: ReadonlySet<string>
): string | null {
  const local = scene.disguiseRoot.toLocal(global);
  const wt = scene.disguiseRoot.worldTransform;
  const disguiseScale = wt ? Math.hypot(wt.a, wt.b) : 1;
  const toleranceRadius = disguiseScale > 1e-6
    ? HIT_TOLERANCE_SCREEN_PX / disguiseScale
    : HIT_TOLERANCE_SCREEN_PX;
  const selectedBoundsPadding = disguiseScale > 1e-6
    ? SELECTED_GLOW_PAD_SCREEN_PX / disguiseScale
    : SELECTED_GLOW_PAD_SCREEN_PX;
  const headOccluder = createHeadOccluder(scene.headLayerClip, scene.disguiseRoot);
  return hitTestDecorationAt(
    ensureDecorationHitIndex(scene, role),
    local.x,
    local.y,
    { toleranceRadius, headOccluder, selectedIds, selectedBoundsPadding, excludedIds }
  );
}

export function applyStageHoverMove(
  position: StagePointerPosition,
  refs: StageRuntimeRefs,
  clearHover: () => void,
  onRenderRequest?: () => void
): void {
  const scene = refs.sceneRef.current;
  if (!scene || !scene.decorationInteractionEnabled) return;
  if (refs.stageDecoClickSelectRef?.current === false) {
    clearHover();
    return;
  }

  const hitId = hitTestStageDecoration(
    scene,
    refs.roleRef.current,
    position,
    refs.selectedIdsRef.current,
    refs.lockedLayerIdsRef?.current
  );
  const canvas = refs.canvasViewRef?.current;
  if (canvas) {
    canvas.style.cursor = hitId ? 'pointer' : '';
  }

  const hoverDeco =
    hitId && !getSelectedIdsSet(refs.selectedIdsRef.current).has(hitId)
      ? resolveHoveredDecoration(scene, hitId, refs.roleRef.current.decorations)
      : null;
  const nextHoverId = hoverDeco?.id ?? null;
  if (nextHoverId !== (scene.hoverHighlightDecoId ?? null)) {
    syncHoverHighlight(scene, hoverDeco);
    onRenderRequest?.();
  }
}
