import { type Application, Assets } from 'pixi.js';
import { type Dispatch, type MutableRefObject, type SetStateAction, useEffect } from 'react';
import { gafSources } from '../../data/gafManifest';
import { getDevTestHooks } from '../../lib/dev/testHooks';
import { DEFAULT_ACTOR_BODY_ANIMATION_LABEL } from '../../lib/runtime/actorBodyAnimation';
import { collectAtlasTextureUrlsForRole, partitionAtlasTextureUrls } from '../../lib/runtime/atlasTextureAvailability';
import { weaponAtlasNeedsLoad } from '../../lib/runtime/weaponAtlasAvailability';
import { applyHeadLayerDisplayTransform } from '../../lib/stage/actorVisuals';
import type { RoleDocument } from '../../types/role';
import { releaseDragBatch } from './dragBatch';
import { clearPeerGlows } from './peerSelectionGlow';
import { destroyReferenceImageDisplay } from './referenceImageVisuals';
import {
  setDecorationInteractionEnabled,
  syncDecorationDisplayRecords,
  syncDisguiseChildOrder,
  syncReferenceImages,
  syncSelectionControllerForIds
} from './sceneSync';
import { hideHoverHighlight } from './selectionControllerSync';
import { ensureRenderWhenTexturesLoad, requestStageRender } from './stageApplicationLifecycle';
import { failedStageAtlasImage } from './stageAtlasResources';
import { createStagePointerHandlers } from './stageInteractions';
import { drawBrushFillOverlay, drawPinOutlineOverlay } from './stageOverlayVisuals';
import { buildStageScene } from './stageSceneBuilder';
import type { BrushFillState, DragState, ReferenceImageOptions, StageRuntimeRefs, StageSceneBuildConfig, StageSceneState } from './types';

export function useStageSceneLifecycle({
  appRef,
  roleRef,
  selectedIdsRef,
  headGlowAlwaysOnRef,
  brushFillRef,
  dragRef,
  sceneRef,
  stageRuntimeRefs,
  stageBuildGenerationRef,
  stageTeardownRef,
  sceneBuildConfigRef,
  hostRef,
  stageBgRef,
  referenceImageOptions,
  sceneKey,
  cancelDeferredStageSync,
  setSceneVersion
}: {
  appRef: MutableRefObject<Application | null>;
  roleRef: MutableRefObject<RoleDocument>;
  selectedIdsRef: MutableRefObject<string[]>;
  headGlowAlwaysOnRef: MutableRefObject<boolean>;
  brushFillRef: MutableRefObject<BrushFillState>;
  dragRef: MutableRefObject<DragState | null>;
  sceneRef: MutableRefObject<StageSceneState | null>;
  stageRuntimeRefs: StageRuntimeRefs;
  stageBuildGenerationRef: MutableRefObject<number>;
  stageTeardownRef: MutableRefObject<(() => void) | null>;
  sceneBuildConfigRef: MutableRefObject<StageSceneBuildConfig>;
  hostRef: MutableRefObject<HTMLDivElement | null>;
  stageBgRef: MutableRefObject<HTMLDivElement | null>;
  referenceImageOptions: ReferenceImageOptions;
  sceneKey: string;
  cancelDeferredStageSync(): void;
  setSceneVersion: Dispatch<SetStateAction<number>>;
}): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: sceneKey intentionally triggers scene rebuilds; read current refs after async texture loads.
  useEffect(() => {
    const app = appRef.current;
    const stage = app?.stage;
    if (!app || !stage) return;

    const buildId = ++stageBuildGenerationRef.current;
    let cancelled = false;
    const buildRole = roleRef.current;
    const urls = collectAtlasTextureUrlsForRole(buildRole);

    partitionAtlasTextureUrls(urls).then(async ({ ok, failed: failedTextures }) => {
      if (cancelled || buildId !== stageBuildGenerationRef.current) return;
      const retries: Promise<unknown>[] = [];
      for (const url of ok) {
        // A new probe can succeed while Texture.from still holds the failed
        // Pixi image. Let Assets replace that cache entry without destroying
        // textures referenced by existing displays.
        if (!failedStageAtlasImage(url)) continue;
        retries.push(
          Assets.load(url).catch(() => {
            failedTextures.add(url);
          })
        );
      }
      if (retries.length) await Promise.all(retries);
      if (cancelled || buildId !== stageBuildGenerationRef.current) return;
      const { stageScale, facingQuarterTurns, bodyAnimationLabel } = sceneBuildConfigRef.current;

      stageTeardownRef.current?.();
      stageTeardownRef.current = null;
      sceneRef.current = null;

      const scene = buildStageScene({
        stage,
        hitArea: app.screen,
        hostRef,
        stageBgRef,
        role: buildRole,
        failedTextures,
        stageScale,
        facingQuarterTurns,
        // Render the current role immediately if a newly selected weapon
        // still needs its optional atlas; playback applies the label when ready.
        bodyAnimationLabel: weaponAtlasNeedsLoad(bodyAnimationLabel) ? DEFAULT_ACTOR_BODY_ANIMATION_LABEL : bodyAnimationLabel,
        onPositionUpdated: () => requestStageRender(app)
      });
      sceneRef.current = scene;
      if (import.meta.env.DEV) getDevTestHooks()?.onStageSceneBuilt?.(scene, buildRole);
      setSceneVersion(version => version + 1);

      const currentRole = roleRef.current;
      applyHeadLayerDisplayTransform(scene.headLayerClip, currentRole);
      drawBrushFillOverlay(scene, brushFillRef.current.mask);
      if (stageRuntimeRefs.pinOutlineRef) {
        drawPinOutlineOverlay(scene, stageRuntimeRefs.pinOutlineRef.current, stageScale, facingQuarterTurns);
      }
      const pinInteractive = (stageRuntimeRefs.pinOutlineRef?.current.mode ?? 'off') !== 'off';
      const lockedReferenceImageIds = stageRuntimeRefs.lockedReferenceImageIdsRef?.current;
      setDecorationInteractionEnabled(scene, !brushFillRef.current.active && !pinInteractive, lockedReferenceImageIds);
      syncDecorationDisplayRecords(scene, currentRole);
      if (stageRuntimeRefs.referenceImagesRef) {
        syncReferenceImages(scene, stageRuntimeRefs.referenceImagesRef.current, referenceImageOptions, lockedReferenceImageIds);
      }
      syncSelectionControllerForIds(scene, selectedIdsRef.current, false, headGlowAlwaysOnRef.current);
      syncDisguiseChildOrder(scene, currentRole, stageRuntimeRefs.layerOrderRef?.current);
      scene.updatePosition();
      const textureWatchUrls = [
        ...ok,
        ...(scene.failedTextures.has(gafSources.actorTexture) ? [] : [gafSources.actorTexture]),
        ...(currentRole.decorations.length > 0 && !scene.failedTextures.has(gafSources.decorationsTexture) ? [gafSources.decorationsTexture] : [])
      ].filter(url => !scene.failedTextures.has(url));
      const cleanupTextureListeners = ensureRenderWhenTexturesLoad(app, textureWatchUrls, () => {
        releaseDragBatch(scene);
        scene.decorationHitIndex = null;
      });
      requestStageRender(app);

      const pointerHandlers = createStagePointerHandlers(stageRuntimeRefs, () => requestStageRender(app));
      stage.on('pointerdown', pointerHandlers.handlePointerDown);
      stage.on('pointermove', pointerHandlers.handleMove);
      stage.on('pointerup', pointerHandlers.handleUp);
      stage.on('pointerupoutside', pointerHandlers.handleUpOutside);
      stage.on('pointercancel', pointerHandlers.handleCancel);

      const canvasView = app.view as HTMLCanvasElement | undefined;
      if (stageRuntimeRefs.canvasViewRef) {
        stageRuntimeRefs.canvasViewRef.current = canvasView ?? null;
      }
      const handleContextMenu = (event: MouseEvent) => {
        if (stageRuntimeRefs.pinOutlineRef && stageRuntimeRefs.pinOutlineRef.current.mode !== 'off') {
          event.preventDefault();
        }
      };
      canvasView?.addEventListener('contextmenu', handleContextMenu);
      canvasView?.addEventListener('pointerleave', pointerHandlers.handlePointerLeave);
      window.addEventListener('pointercancel', pointerHandlers.handleNativeCancel, true);

      stageTeardownRef.current = () => {
        destroyStageScene({
          canvasView,
          handleContextMenu,
          pointerHandlers,
          cleanupTextureListeners,
          scene,
          stage,
          dragRef,
          sceneRef,
          stageRuntimeRefs
        });
      };
    });

    return () => {
      cancelled = true;
      cancelDeferredStageSync();
      stageTeardownRef.current?.();
      stageTeardownRef.current = null;
    };
  }, [
    appRef,
    brushFillRef,
    headGlowAlwaysOnRef,
    cancelDeferredStageSync,
    referenceImageOptions,
    dragRef,
    roleRef,
    sceneBuildConfigRef,
    sceneKey,
    sceneRef,
    selectedIdsRef,
    setSceneVersion,
    stageBuildGenerationRef,
    stageRuntimeRefs,
    stageTeardownRef,
    hostRef,
    stageBgRef
  ]);
}

function destroyStageScene({
  canvasView,
  handleContextMenu,
  pointerHandlers,
  cleanupTextureListeners,
  scene,
  stage,
  dragRef,
  sceneRef,
  stageRuntimeRefs
}: {
  canvasView: HTMLCanvasElement | undefined;
  handleContextMenu: (event: MouseEvent) => void;
  pointerHandlers: ReturnType<typeof createStagePointerHandlers>;
  cleanupTextureListeners: () => void;
  scene: StageSceneState;
  stage: Application['stage'];
  dragRef: MutableRefObject<DragState | null>;
  sceneRef: MutableRefObject<StageSceneState | null>;
  stageRuntimeRefs: StageRuntimeRefs;
}): void {
  canvasView?.removeEventListener('contextmenu', handleContextMenu);
  canvasView?.removeEventListener('pointerleave', pointerHandlers.handlePointerLeave);
  window.removeEventListener('pointercancel', pointerHandlers.handleNativeCancel, true);
  cleanupTextureListeners();
  pointerHandlers.dispose();
  releaseDragBatch(scene);
  scene.peerCursors?.destroy();
  clearPeerGlows(scene);
  hideHoverHighlight(scene);
  const activeDrag = dragRef.current;
  dragRef.current = null;
  if (activeDrag?.visual.kind === 'preview' && !activeDrag.visual.container.destroyed) {
    activeDrag.visual.container.destroy({ children: true });
  }
  if (scene.dragPreviewContainer && !scene.dragPreviewContainer.destroyed) {
    scene.dragPreviewContainer.destroy({ children: true });
  }
  scene.dragPreviewContainer = null;
  scene.pinOutlineLabelPool = [];
  stageRuntimeRefs.brushDrawRef.current = null;
  if (stageRuntimeRefs.pinOutlineDragRef) {
    stageRuntimeRefs.pinOutlineDragRef.current = null;
  }
  for (const record of scene.referenceImageDisplays.values()) {
    destroyReferenceImageDisplay(record);
  }
  scene.referenceImageDisplays.clear();
  scene.referenceImagesById.clear();
  if (!stage.destroyed) {
    stage.off('pointerdown', pointerHandlers.handlePointerDown);
    stage.off('pointermove', pointerHandlers.handleMove);
    stage.off('pointerup', pointerHandlers.handleUp);
    stage.off('pointerupoutside', pointerHandlers.handleUpOutside);
    stage.off('pointercancel', pointerHandlers.handleCancel);
    for (const child of stage.removeChildren()) {
      if (!child.destroyed) child.destroy({ children: true });
    }
  }
  scene.decoDisplays.clear();
  scene.decorationsById.clear();
  scene.selectionDragVisualsById.clear();
  scene.selectionDragVisualDisplayKeysById.clear();
  if (scene.marqueeSelectionGraphic && !scene.marqueeSelectionGraphic.destroyed) {
    scene.marqueeSelectionGraphic.destroy({ children: true });
  }
  scene.lastDisguiseChildOrder = [];
  if (sceneRef.current === scene) {
    sceneRef.current = null;
  }
}
