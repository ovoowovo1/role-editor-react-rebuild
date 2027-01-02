import type { Application } from 'pixi.js';
import { type MutableRefObject, useEffect } from 'react';
import type { BrushFillMask } from '../../lib/conversion/brushFillToDeco';
import type { Vec2 } from '../../lib/conversion/pinOutlineGeometry';
import type { PinOutlineDraft, PinOutlineInteractionMode } from '../../types/pinOutline';
import { requestStageRender } from './stageApplicationLifecycle';
import { drawBrushFillOverlay, drawPinOutlineOverlay } from './stageOverlayVisuals';
import type { BrushDrawState, PinOutlineDragState, PinOutlineSecondaryOverlay, PinOutlineStageState, PinOutlineVisualTheme, StageSceneState } from './types';

export function useStageOverlaySync({
  appRef,
  sceneRef,
  sceneVersion,
  brushDrawRef,
  brushFillMask,
  pinOutlineRef,
  pinOutlineDragRef,
  pinOutlineMode,
  pinOutlineDraft,
  pinOutlineTheme = 'outline',
  pinOutlineSecondaryOverlay = null,
  pinOutlineConstrainPolygon = null,
  pinOutlineOutOfBoundsPinIds,
  pinOutlineOutOfBoundsEdgePinIds,
  stageScale,
  facingQuarterTurns
}: {
  appRef: MutableRefObject<Application | null>;
  sceneRef: MutableRefObject<StageSceneState | null>;
  sceneVersion: number;
  brushDrawRef: MutableRefObject<BrushDrawState | null>;
  brushFillMask: BrushFillMask;
  pinOutlineRef: MutableRefObject<PinOutlineStageState>;
  pinOutlineDragRef: MutableRefObject<PinOutlineDragState | null>;
  pinOutlineMode: PinOutlineInteractionMode;
  pinOutlineDraft: PinOutlineDraft;
  pinOutlineTheme?: PinOutlineVisualTheme;
  pinOutlineSecondaryOverlay?: PinOutlineSecondaryOverlay | null;
  pinOutlineConstrainPolygon?: readonly Vec2[] | null;
  pinOutlineOutOfBoundsPinIds?: ReadonlySet<string>;
  pinOutlineOutOfBoundsEdgePinIds?: ReadonlySet<string>;
  stageScale: number;
  facingQuarterTurns: number;
}): void {
  useEffect(() => {
    void sceneVersion;
    const scene = sceneRef.current;
    if (!scene || brushDrawRef.current) return;
    drawBrushFillOverlay(scene, brushFillMask);
    requestStageRender(appRef.current);
  }, [appRef, brushDrawRef, brushFillMask, sceneRef, sceneVersion]);

  useEffect(() => {
    void sceneVersion;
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
}
