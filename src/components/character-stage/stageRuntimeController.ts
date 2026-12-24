import { useLayoutEffect, useMemo, useRef } from 'react';
import type { Application } from 'pixi.js';
import type { BrushFillMask } from '../../lib/conversion/brushFillToDeco';
import type { Vec2 } from '../../lib/conversion/pinOutlineGeometry';
import type {
  PinOutlineDraft,
  PinOutlineDraftChangeOptions,
  PinOutlineInteractionMode
} from '../../types/pinOutline';
import type { DragPreview, CollabCursorPoint } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import type { ReferenceImageLayer } from '../../types/referenceImage';
import { beginReferenceImageDrag } from './dragInteractions';
import { clearStageDecorationHover } from './selectionControllerSync';
import { requestStageRender } from './stageApplicationLifecycle';
import type {
  BrushDrawState,
  BrushFillState,
  DragState,
  PinOutlineDragState,
  PinOutlineSecondaryOverlay,
  PinOutlineStageState,
  PinOutlineVisualTheme,
  StageCallbacks,
  StageRuntimeRefs,
  StageSceneBuildConfig,
  StageSceneState
} from './types';

const EMPTY_LOCKED_IDS: ReadonlySet<string> = new Set();

interface StageRuntimeControllerOptions {
  role: RoleDocument;
  selectedIds: string[];
  selectedReferenceImageId: string | null;
  stageScale: number;
  facingQuarterTurns: number;
  bodyAnimationLabel: string;
  brushFillActive: boolean;
  brushFillBrushSize: number;
  brushFillMask: BrushFillMask;
  pinOutlineMode: PinOutlineInteractionMode;
  pinOutlineDraft: PinOutlineDraft;
  pinOutlineTheme?: PinOutlineVisualTheme;
  pinOutlineSecondaryOverlay?: PinOutlineSecondaryOverlay | null;
  pinOutlineConstrainPolygon?: readonly Vec2[] | null;
  pinOutlineOutOfBoundsPinIds?: ReadonlySet<string>;
  pinOutlineOutOfBoundsEdgePinIds?: ReadonlySet<string>;
  headGlowAlwaysOn: boolean;
  stageDecoClickSelect?: boolean;
  lockedLayerIds?: ReadonlySet<string>;
  lockedReferenceImageIds?: ReadonlySet<string>;
  referenceImages: ReferenceImageLayer[];
  layerOrder: string[];
  onCommitDrag(selectionIds: readonly string[], dx: number, dy: number): void;
  onCommitReferenceImageDrag(id: string, dx: number, dy: number): void;
  onSelectDecoration?(id: string, additive: boolean): void;
  onSelectMultipleDecorations?(ids: string[]): void;
  onClearSelection(): void;
  onBrushFillMaskChange?(mask: BrushFillMask): void;
  onPinOutlineDraftChange?(draft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions): void;
  onCollabDragPreview?(preview: DragPreview | null, cursor?: CollabCursorPoint | null): void;
  onCollabCursorMove?(point: CollabCursorPoint | null): void;
}

export function useStageRuntimeController({
  role,
  selectedIds,
  selectedReferenceImageId,
  stageScale,
  facingQuarterTurns,
  bodyAnimationLabel,
  brushFillActive,
  brushFillBrushSize,
  brushFillMask,
  pinOutlineMode,
  pinOutlineDraft,
  pinOutlineTheme = 'outline',
  pinOutlineSecondaryOverlay = null,
  pinOutlineConstrainPolygon = null,
  pinOutlineOutOfBoundsPinIds,
  pinOutlineOutOfBoundsEdgePinIds,
  headGlowAlwaysOn,
  stageDecoClickSelect = true,
  lockedLayerIds = EMPTY_LOCKED_IDS,
  lockedReferenceImageIds = EMPTY_LOCKED_IDS,
  referenceImages,
  layerOrder,
  onCommitDrag,
  onCommitReferenceImageDrag,
  onSelectDecoration,
  onSelectMultipleDecorations,
  onClearSelection,
  onBrushFillMaskChange,
  onPinOutlineDraftChange,
  onCollabDragPreview,
  onCollabCursorMove
}: StageRuntimeControllerOptions) {
  const appRef = useRef<Application | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const brushDrawRef = useRef<BrushDrawState | null>(null);
  const pinOutlineDragRef = useRef<PinOutlineDragState | null>(null);
  const stageScaleRef = useRef(stageScale);
  const facingQuarterTurnsRef = useRef(facingQuarterTurns);
  const canvasViewRef = useRef<HTMLCanvasElement | null>(null);
  const sceneRef = useRef<StageSceneState | null>(null);
  const roleRef = useRef(role);
  const selectedIdsRef = useRef(selectedIds);
  const selectedReferenceImageIdRef = useRef(selectedReferenceImageId);
  const headGlowAlwaysOnRef = useRef(headGlowAlwaysOn);
  const stageDecoClickSelectRef = useRef(stageDecoClickSelect);
  const lockedLayerIdsRef = useRef<ReadonlySet<string>>(lockedLayerIds);
  const lockedReferenceImageIdsRef = useRef<ReadonlySet<string>>(lockedReferenceImageIds);
  const referenceImagesRef = useRef(referenceImages);
  const layerOrderRef = useRef(layerOrder);
  const callbacksRef = useRef<StageCallbacks>({
    onCommitDrag,
    onCommitReferenceImageDrag,
    onSelectDecoration,
    onSelectMultipleDecorations,
    onClearSelection,
    onBrushFillMaskChange,
    onPinOutlineDraftChange,
    onCollabDragPreview,
    onCollabCursorMove
  });
  const brushFillRef = useRef<BrushFillState>({
    active: brushFillActive,
    brushSize: brushFillBrushSize,
    mask: brushFillMask
  });
  const pinOutlineRef = useRef<PinOutlineStageState>({
    mode: pinOutlineMode,
    draft: pinOutlineDraft,
    hoveredTarget: null,
    activeTheme: pinOutlineTheme,
    secondaryOverlay: pinOutlineSecondaryOverlay,
    constrainPolygon: pinOutlineConstrainPolygon,
    outOfBoundsPinIds: pinOutlineOutOfBoundsPinIds,
    outOfBoundsEdgePinIds: pinOutlineOutOfBoundsEdgePinIds
  });
  const stageBuildGenerationRef = useRef(0);
  const stageTeardownRef = useRef<(() => void) | null>(null);
  const lastPlaybackResetRef = useRef({ sceneVersion: -1, label: '', restartKey: -1 });
  const sceneBuildConfigRef = useRef<StageSceneBuildConfig>({
    stageScale,
    facingQuarterTurns,
    bodyAnimationLabel
  });

  // Keep imperative Pixi handlers on committed React state. A layout effect
  // runs before pointer input can resume and avoids exposing aborted renders.
  useLayoutEffect(() => {
    roleRef.current = role;
    selectedIdsRef.current = selectedIds;
    selectedReferenceImageIdRef.current = selectedReferenceImageId;
    headGlowAlwaysOnRef.current = headGlowAlwaysOn;
    stageDecoClickSelectRef.current = stageDecoClickSelect;
    lockedLayerIdsRef.current = lockedLayerIds;
    lockedReferenceImageIdsRef.current = lockedReferenceImageIds;
    referenceImagesRef.current = referenceImages;
    layerOrderRef.current = layerOrder;
    callbacksRef.current = {
      onCommitDrag,
      onCommitReferenceImageDrag,
      onSelectDecoration,
      onSelectMultipleDecorations,
      onClearSelection,
      onBrushFillMaskChange,
      onPinOutlineDraftChange,
      onCollabDragPreview,
      onCollabCursorMove
    };
    brushFillRef.current = {
      active: brushFillActive,
      brushSize: brushFillBrushSize,
      mask: brushFillMask
    };
    if (!brushFillActive) {
      brushDrawRef.current = null;
    }
    pinOutlineRef.current = {
      mode: pinOutlineMode,
      draft: pinOutlineDraft,
      hoveredTarget: pinOutlineMode === 'off' ? null : pinOutlineRef.current.hoveredTarget ?? null,
      activeTheme: pinOutlineTheme,
      secondaryOverlay: pinOutlineSecondaryOverlay,
      constrainPolygon: pinOutlineConstrainPolygon,
      outOfBoundsPinIds: pinOutlineOutOfBoundsPinIds,
      outOfBoundsEdgePinIds: pinOutlineOutOfBoundsEdgePinIds
    };
    if (pinOutlineMode === 'off') {
      pinOutlineDragRef.current = null;
    }
    stageScaleRef.current = stageScale;
    facingQuarterTurnsRef.current = facingQuarterTurns;
    canvasViewRef.current = (appRef.current?.view as HTMLCanvasElement | undefined) ?? null;
    sceneBuildConfigRef.current = {
      stageScale,
      facingQuarterTurns,
      bodyAnimationLabel
    };
  }, [
    bodyAnimationLabel,
    brushFillActive,
    brushFillBrushSize,
    brushFillMask,
    pinOutlineMode,
    pinOutlineDraft,
    pinOutlineTheme,
    pinOutlineSecondaryOverlay,
    pinOutlineConstrainPolygon,
    pinOutlineOutOfBoundsPinIds,
    pinOutlineOutOfBoundsEdgePinIds,
    headGlowAlwaysOn,
    stageDecoClickSelect,
    lockedLayerIds,
    lockedReferenceImageIds,
    onCollabDragPreview,
    onCollabCursorMove,
    onCommitReferenceImageDrag,
    facingQuarterTurns,
    onBrushFillMaskChange,
    onPinOutlineDraftChange,
    onClearSelection,
    onCommitDrag,
    onSelectDecoration,
    onSelectMultipleDecorations,
    role,
    referenceImages,
    selectedIds,
    selectedReferenceImageId,
    stageScale,
    layerOrder
  ]);

  // A keyboard activation can toggle click-selection while the pointer is
  // stationary. Clear any existing hover immediately, not on the next move.
  useLayoutEffect(() => {
    if (!stageDecoClickSelect && clearStageDecorationHover(sceneRef.current, canvasViewRef.current)) {
      requestStageRender(appRef.current);
    }
  }, [stageDecoClickSelect]);

  useLayoutEffect(() => {
    const hoveredId = sceneRef.current?.hoverHighlightDecoId;
    if (hoveredId && lockedLayerIds.has(hoveredId) && clearStageDecorationHover(sceneRef.current, canvasViewRef.current)) {
      requestStageRender(appRef.current);
    }
  }, [lockedLayerIds]);

  const stageRuntimeRefs = useMemo<StageRuntimeRefs>(
    () => ({
      roleRef,
      selectedIdsRef,
      selectedReferenceImageIdRef,
      callbacksRef,
      brushFillRef,
      pinOutlineRef,
      pinOutlineDragRef,
      stageScaleRef,
      facingQuarterTurnsRef,
      canvasViewRef,
      sceneRef,
      dragRef,
      brushDrawRef,
      referenceImagesRef,
      layerOrderRef,
      headGlowAlwaysOnRef,
      stageDecoClickSelectRef,
      lockedLayerIdsRef,
      lockedReferenceImageIdsRef
    }),
    []
  );

  const referenceImageOptions = useMemo(
    () => ({
      onPointerDown: (id: string, global: { x: number; y: number }, root: import('pixi.js').Container) => {
        if (stageRuntimeRefs.selectedReferenceImageIdRef.current !== id) return;
        if (stageRuntimeRefs.lockedReferenceImageIdsRef?.current.has(id)) return;
        beginReferenceImageDrag(id, global, root, stageRuntimeRefs);
      }
    }),
    [stageRuntimeRefs]
  );

  return {
    appRef,
    dragRef,
    brushDrawRef,
    pinOutlineDragRef,
    pinOutlineRef,
    stageScaleRef,
    referenceImagesRef,
    layerOrderRef,
    sceneRef,
    roleRef,
    selectedIdsRef,
    selectedReferenceImageIdRef,
    headGlowAlwaysOnRef,
    brushFillRef,
    stageBuildGenerationRef,
    stageTeardownRef,
    lastPlaybackResetRef,
    sceneBuildConfigRef,
    stageRuntimeRefs,
    referenceImageOptions
  };
}
