import { releaseDragBatch } from './dragBatch';
import { decorationTransformsBetween } from '../../lib/editor/decorationEdits';
import { syncPeerGlows } from './peerSelectionGlow';
import { useEffect, useRef, type MutableRefObject } from 'react';
import type { Application } from 'pixi.js';
import { DEFER_STAGE_SYNC_DECO_COUNT } from '../../constants/stage';
import type { BrushFillMask } from '../../lib/conversion/brushFillToDeco';
import type { Vec2 } from '../../lib/conversion/pinOutlineGeometry';
import type { PinOutlineDraft, PinOutlineInteractionMode } from '../../types/pinOutline';
import type { RemotePeerPresence } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import { applyHeadLayerDisplayTransform, syncActorParts } from '../../lib/stage/actorVisuals';
import { invalidateHeadShapesCache } from './hitShapes';
import { syncRemoteDrags } from './remoteDrag';
import {
  setDecorationInteractionEnabled,
  isDecorationDisplaySyncCurrent,
  syncDecorationDisplayRecords,
  syncReferenceImages,
  syncDisguiseChildOrder,
  syncSelectionControllerForIds,
} from './sceneSync';
import { hideHoverHighlight } from './selectionControllerSync';
import { drawBrushFillOverlay, drawPinOutlineOverlay } from './stageOverlayVisuals';
import { ensureRenderWhenTexturesLoad, requestStageRender } from './stageApplicationLifecycle';
import { failedStageAtlasImage } from './stageAtlasResources';
import { gafSources } from '../../mock/gafManifest';
import type {
  BrushDrawState,
  DragState,
  PinOutlineDragState,
  PinOutlineSecondaryOverlay,
  PinOutlineStageState,
  PinOutlineVisualTheme,
  ReferenceImageOptions,
  StageSceneState
} from './types';
import type { ReferenceImageLayer } from '../../types/referenceImage';

interface StageDisplaySyncOptions {
  role: RoleDocument;
  actorPartsKey: string;
  onRequestSceneRebuild(): void;
  selectedIds: string[];
  brushFillActive: boolean;
  brushFillMask: BrushFillMask;
  pinOutlineMode: PinOutlineInteractionMode;
  pinOutlineDraft: PinOutlineDraft;
  pinOutlineTheme?: PinOutlineVisualTheme;
  pinOutlineSecondaryOverlay?: PinOutlineSecondaryOverlay | null;
  pinOutlineConstrainPolygon?: readonly Vec2[] | null;
  pinOutlineOutOfBoundsPinIds?: ReadonlySet<string>;
  pinOutlineOutOfBoundsEdgePinIds?: ReadonlySet<string>;
  stageScale: number;
  facingQuarterTurns: number;
  headGlowAlwaysOn: boolean;
  referenceImages: ReferenceImageLayer[];
  lockedReferenceImageIds?: ReadonlySet<string>;
  layerOrder: string[];
  motion?: import('../../types/collab').PeerMotionSource;
  remotePeers?: readonly RemotePeerPresence[];
  referenceImageOptions: ReferenceImageOptions;
  sceneVersion: number;
  appRef: MutableRefObject<Application | null>;
  roleRef: MutableRefObject<RoleDocument>;
  selectedIdsRef: MutableRefObject<string[]>;
  layerOrderRef: MutableRefObject<string[]>;
  headGlowAlwaysOnRef: MutableRefObject<boolean>;
  sceneRef: MutableRefObject<StageSceneState | null>;
  dragRef: MutableRefObject<DragState | null>;
  brushDrawRef: MutableRefObject<BrushDrawState | null>;
  pinOutlineRef: MutableRefObject<PinOutlineStageState>;
  pinOutlineDragRef: MutableRefObject<PinOutlineDragState | null>;
  scheduleDeferredStageSync(run: () => void): void;
  cancelDeferredStageSync(): void;
}

function activeDecorationDragIds(drag: DragState | null): ReadonlySet<string> | null {
  return drag ? new Set(drag.selectionIds) : null;
}

export function useStageDisplaySync({
  role,
  actorPartsKey,
  onRequestSceneRebuild,
  selectedIds,
  brushFillActive,
  brushFillMask,
  pinOutlineMode,
  pinOutlineDraft,
  pinOutlineTheme = 'outline',
  pinOutlineSecondaryOverlay = null,
  pinOutlineConstrainPolygon = null,
  pinOutlineOutOfBoundsPinIds,
  pinOutlineOutOfBoundsEdgePinIds,
  stageScale,
  facingQuarterTurns,
  headGlowAlwaysOn,
  referenceImages,
  lockedReferenceImageIds,
  layerOrder,
  motion,
  remotePeers = [],
  referenceImageOptions,
  sceneVersion,
  appRef,
  roleRef,
  selectedIdsRef,
  layerOrderRef,
  headGlowAlwaysOnRef,
  sceneRef,
  dragRef,
  brushDrawRef,
  pinOutlineRef,
  pinOutlineDragRef,
  scheduleDeferredStageSync,
  cancelDeferredStageSync
}: StageDisplaySyncOptions): void {
  // Interaction is independent from role and selection updates. Running this
  // first also means displays created in the same commit inherit the right mode.
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    const pinActive = pinOutlineMode !== 'off';
    const toolActive = brushFillActive || pinActive;
    setDecorationInteractionEnabled(scene, !toolActive && !dragRef.current, lockedReferenceImageIds);
    const canvas = appRef.current?.view as HTMLCanvasElement | undefined;
    if (canvas) {
      canvas.style.cursor = brushFillActive || pinOutlineMode === 'add'
        ? 'crosshair'
        : pinOutlineMode === 'edit'
          ? 'default'
          : '';
    }
  }, [appRef, brushFillActive, pinOutlineMode, dragRef, lockedReferenceImageIds, sceneRef, sceneVersion]);

  const lastSyncedActorPartsRef = useRef<{ scene: StageSceneState | null; key: string }>({
    scene: null,
    key: ''
  });
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    if (lastSyncedActorPartsRef.current.scene === scene && lastSyncedActorPartsRef.current.key === actorPartsKey) {
      return;
    }
    const isInitialForScene = lastSyncedActorPartsRef.current.scene !== scene;
    lastSyncedActorPartsRef.current = { scene, key: actorPartsKey };
    if (isInitialForScene) return;
    if (scene.failedTextures.size > 0) {
      onRequestSceneRebuild();
      return;
    }
    const { headFrameChanged } = syncActorParts(scene, roleRef.current);
    if (headFrameChanged) {
      invalidateHeadShapesCache(scene.headLayerClip);
      scene.decorationHitIndex = null;
      syncSelectionControllerForIds(
        scene,
        selectedIdsRef.current,
        Boolean(dragRef.current),
        headGlowAlwaysOnRef.current
      );
    }
    requestStageRender(appRef.current);
  }, [actorPartsKey, appRef, dragRef, headGlowAlwaysOnRef, onRequestSceneRebuild, roleRef, sceneRef, sceneVersion, selectedIdsRef]);

  const hasDecorations = role.decorations.length > 0;
  useEffect(() => {
    if (!hasDecorations) return;
    const url = gafSources.decorationsTexture;
    const retry = () => {
      // On this path the live sprites already reference the failed base
      // texture. Retry its existing image so Pixi updates them in place.
      // Scenes that skipped drawing a failed atlas still use rebuild recovery.
      if (sceneRef.current?.failedTextures.has(url)) return;
      const image = failedStageAtlasImage(url);
      if (image) image.src = url;
    };
    retry();
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [hasDecorations, sceneRef]);

  const peersRef = useRef(remotePeers);
  useEffect(() => {
    peersRef.current = motion?.current ?? remotePeers;
  }, [motion, remotePeers]);

  useEffect(() => {
    if (!motion) return;
    let queuedScene: StageSceneState | null = null;
    const applyDrag = () => {
      if (queuedScene && queuedScene === sceneRef.current) {
        syncRemoteDrags(queuedScene, roleRef.current, motion.current, dragRef.current, true, motion.localTransformIds);
      }
      queuedScene = null;
    };
    motion.draw = dragging => {
      const scene = sceneRef.current;
      peersRef.current = motion.current;
      if (!scene) return;
      scene.peerCursors?.update(motion.current);
      if (!dragging) return;
      queuedScene = scene;
      requestStageRender(appRef.current, applyDrag);
    };
    return () => {
      queuedScene = null;
      delete motion.draw;
    };
  }, [motion, appRef, sceneRef, roleRef, dragRef]);

  useEffect(() => {
    let cleanupTextureListeners: (() => void) | undefined;
    const syncDisplays = (repairDependentPaths: boolean) => {
      const currentScene = sceneRef.current;
      if (!currentScene) return;
      const activeDrag = dragRef.current;
      const currentRole = roleRef.current;
      applyHeadLayerDisplayTransform(currentScene.headLayerClip, currentRole);
      syncDecorationDisplayRecords(
        currentScene,
        currentRole,
        activeDecorationDragIds(activeDrag)
      );
      syncReferenceImages(currentScene, referenceImages, referenceImageOptions, lockedReferenceImageIds);

      // Selection/order effects may have run before a deferred display update.
      // Repair them from current refs without turning ordinary selection changes
      // back into a full decoration scan.
      if (repairDependentPaths) {
        syncSelectionControllerForIds(
          currentScene,
          selectedIdsRef.current,
          Boolean(activeDrag),
          headGlowAlwaysOnRef.current
        );
        syncDisguiseChildOrder(
          currentScene,
          currentRole,
          layerOrderRef.current
        );
      }
      syncRemoteDrags(currentScene, currentRole, peersRef.current, activeDrag, false, motion?.localTransformIds);
      if (repairDependentPaths) syncPeerGlows(currentScene, peersRef.current, selectedIdsRef.current);
      const watchUrls = [
        ...(currentRole.decorations.length > 0 && !currentScene.failedTextures.has(gafSources.decorationsTexture)
          ? [gafSources.decorationsTexture]
          : []),
        ...referenceImages.map((img) => img.src)
      ];
      cleanupTextureListeners = ensureRenderWhenTexturesLoad(
        appRef.current,
        watchUrls,
        () => {
          releaseDragBatch(currentScene);
          currentScene.decorationHitIndex = null;
        }
      );
      requestStageRender(appRef.current);
    };

    const previous = sceneRef.current?.displaySync?.decorations;
    const sameDecorations = previous === role.decorations;
    const knownTransforms = sameDecorations || Boolean(previous && decorationTransformsBetween(previous, role.decorations));
    const deferred = !knownTransforms && role.decorations.length >= DEFER_STAGE_SYNC_DECO_COUNT;
    if (deferred) {
      scheduleDeferredStageSync(() => syncDisplays(true));
    } else {
      cancelDeferredStageSync();
      syncDisplays(false);
    }
    return () => {
      if (deferred) cancelDeferredStageSync();
      // A broken or still-loading atlas may not emit another event. Release
      // this pass's listeners when its scene or role is replaced.
      cleanupTextureListeners?.();
    };
  }, [
    cancelDeferredStageSync,
    dragRef,
    role.decorations,
    referenceImages,
    lockedReferenceImageIds,
    referenceImageOptions,
    role.headLayer,
    role.partFrames?.head,
    role.partScales?.head,
    role.parts.head,
    roleRef,
    sceneRef,
    scheduleDeferredStageSync,
    selectedIdsRef,
    motion,
    sceneVersion
  ]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    // A large role update can defer display synchronization. Do not rebuild
    // the selection controller from the previous lookup while that update is
    // pending; the deferred display pass will restore it after the lookup is
    // current.
    if (!isDecorationDisplaySyncCurrent(scene, role)) return;
    if (scene.hoverHighlightDecoId && selectedIds.includes(scene.hoverHighlightDecoId)) {
      hideHoverHighlight(scene);
    }
    syncSelectionControllerForIds(
      scene,
      selectedIds,
      Boolean(dragRef.current),
      headGlowAlwaysOn
    );
    requestStageRender(appRef.current);
  }, [appRef, dragRef, headGlowAlwaysOn, role, sceneRef, sceneVersion, selectedIds]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || brushDrawRef.current) return;
    drawBrushFillOverlay(scene, brushFillMask);
    requestStageRender(appRef.current);
  }, [appRef, brushDrawRef, brushFillMask, sceneRef, sceneVersion]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || pinOutlineDragRef.current) return;
    drawPinOutlineOverlay(
      scene,
      {
        mode: pinOutlineMode,
        draft: pinOutlineDraft,
        hoveredTarget: pinOutlineRef.current.hoveredTarget,
        activeTheme: pinOutlineTheme,
        secondaryOverlay: pinOutlineSecondaryOverlay,
        constrainPolygon: pinOutlineConstrainPolygon,
        outOfBoundsPinIds: pinOutlineOutOfBoundsPinIds,
        outOfBoundsEdgePinIds: pinOutlineOutOfBoundsEdgePinIds
      },
      stageScale,
      facingQuarterTurns
    );
    requestStageRender(appRef.current);
  }, [
    appRef,
    facingQuarterTurns,
    pinOutlineConstrainPolygon,
    pinOutlineDraft,
    pinOutlineDragRef,
    pinOutlineMode,
    pinOutlineOutOfBoundsEdgePinIds,
    pinOutlineOutOfBoundsPinIds,
    pinOutlineRef,
    pinOutlineSecondaryOverlay,
    pinOutlineTheme,
    sceneRef,
    sceneVersion,
    stageScale
  ]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    syncDisguiseChildOrder(scene, role, layerOrder);
    requestStageRender(appRef.current);
  }, [appRef, dragRef, layerOrder, referenceImages, role.decorations, role.layerOrder, sceneRef, sceneVersion]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    syncRemoteDrags(scene, role, peersRef.current, dragRef.current, false, motion?.localTransformIds);
    syncPeerGlows(scene, peersRef.current, selectedIds);
    scene.peerCursors?.update(peersRef.current);
    // requestStageRender already coalesces renders into one animation frame per app.
    requestStageRender(appRef.current);
  }, [appRef, dragRef, facingQuarterTurns, motion, remotePeers, role, sceneRef, sceneVersion, selectedIds, stageScale]);
}
