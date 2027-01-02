import type { Application } from 'pixi.js';
import { useLayoutEffect, useMemo, useRef } from 'react';
import type { BrushFillMask } from '../../lib/conversion/brushFillToDeco';
import { EMPTY_PIN_OUTLINE_DRAFT } from '../../types/pinOutline';
import type { ReferenceImageLayer } from '../../types/referenceImage';
import type { RoleDocument } from '../../types/role';
import { beginReferenceImageDrag } from './dragInteractions';
import { clearStageDecorationHover } from './selectionControllerSync';
import { requestStageRender } from './stageApplicationLifecycle';
import type {
  BrushDrawState,
  BrushFillState,
  DragState,
  PinOutlineDragState,
  PinOutlineStageState,
  StageBrushFillConfig,
  StageCallbacks,
  StageCollabConfig,
  StageInteractionOptions,
  StageLocksConfig,
  StagePinOutlineConfig,
  StagePlaybackConfig,
  StageRuntimeRefs,
  StageSceneBuildConfig,
  StageSceneState,
  StageSelectionHandlers
} from './types';

const EMPTY_LOCKED_IDS: ReadonlySet<string> = new Set();
export const EMPTY_BRUSH_FILL_MASK: BrushFillMask = { points: [] };

export type CompleteStageRuntimeRefs = StageRuntimeRefs &
  Required<Pick<StageRuntimeRefs, 'headGlowAlwaysOnRef' | 'layerOrderRef' | 'pinOutlineRef' | 'pinOutlineDragRef'>>;

export function normalizeStageConfig(config: {
  options?: StageInteractionOptions;
  locks?: StageLocksConfig;
  brushFill?: StageBrushFillConfig;
  pinOutline?: StagePinOutlineConfig;
}) {
  return {
    headGlowAlwaysOn: config.options?.headGlowAlwaysOn ?? false,
    stageDecoClickSelect: config.options?.stageDecoClickSelect ?? true,
    lockedLayerIds: config.locks?.lockedLayerIds ?? EMPTY_LOCKED_IDS,
    lockedReferenceImageIds: config.locks?.lockedReferenceImageIds ?? EMPTY_LOCKED_IDS,
    brushFillActive: config.brushFill?.active ?? false,
    brushFillBrushSize: config.brushFill?.brushSize ?? 18,
    brushFillMask: config.brushFill?.mask ?? EMPTY_BRUSH_FILL_MASK,
    pinOutlineMode: config.pinOutline?.mode ?? 'off',
    pinOutlineDraft: config.pinOutline?.draft ?? EMPTY_PIN_OUTLINE_DRAFT,
    pinOutlineTheme: config.pinOutline?.theme ?? 'outline',
    pinOutlineSecondaryOverlay: config.pinOutline?.secondaryOverlay ?? null,
    pinOutlineConstrainPolygon: config.pinOutline?.constrainPolygon ?? null,
    pinOutlineOutOfBoundsPinIds: config.pinOutline?.outOfBoundsPinIds,
    pinOutlineOutOfBoundsEdgePinIds: config.pinOutline?.outOfBoundsEdgePinIds
  };
}

export interface StageRuntimeControllerOptions {
  role: RoleDocument;
  selectedIds: string[];
  selectedReferenceImageId: string | null;
  referenceImages: ReferenceImageLayer[];
  layerOrder: string[];
  stageScale: number;
  facingQuarterTurns: number;
  playback: Pick<StagePlaybackConfig, 'bodyAnimationLabel'>;
  options?: StageInteractionOptions;
  locks?: StageLocksConfig;
  brushFill?: StageBrushFillConfig;
  pinOutline?: StagePinOutlineConfig;
  collab?: Pick<StageCollabConfig, 'onDragPreview' | 'onCursorMove'>;
  handlers: StageSelectionHandlers;
}

export function useStageRuntimeController({
  role,
  selectedIds,
  selectedReferenceImageId,
  referenceImages,
  layerOrder,
  stageScale,
  facingQuarterTurns,
  playback,
  options,
  locks,
  brushFill,
  pinOutline,
  collab,
  handlers
}: StageRuntimeControllerOptions) {
  const bodyAnimationLabel = playback.bodyAnimationLabel;
  const {
    headGlowAlwaysOn,
    stageDecoClickSelect,
    lockedLayerIds,
    lockedReferenceImageIds,
    brushFillActive,
    brushFillBrushSize,
    brushFillMask,
    pinOutlineMode,
    pinOutlineDraft,
    pinOutlineTheme,
    pinOutlineSecondaryOverlay,
    pinOutlineConstrainPolygon,
    pinOutlineOutOfBoundsPinIds,
    pinOutlineOutOfBoundsEdgePinIds
  } = normalizeStageConfig({ options, locks, brushFill, pinOutline });
  const onCommitDrag = handlers.onCommitDrag;
  const onCommitReferenceImageDrag = handlers.onCommitReferenceImageDrag;
  const onSelectDecoration = handlers.onSelectDecoration;
  const onSelectMultipleDecorations = handlers.onSelectMultipleDecorations;
  const onClearSelection = handlers.onClearSelection;
  const onBrushFillMaskChange = brushFill?.onMaskChange;
  const onPinOutlineDraftChange = pinOutline?.onDraftChange;
  const onCollabDragPreview = collab?.onDragPreview;
  const onCollabCursorMove = collab?.onCursorMove;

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

  // Keep imperative Pixi handlers on committed React state, split by update cadence.
  useLayoutEffect(() => {
    roleRef.current = role;
    selectedIdsRef.current = selectedIds;
    selectedReferenceImageIdRef.current = selectedReferenceImageId;
    referenceImagesRef.current = referenceImages;
    layerOrderRef.current = layerOrder;
    canvasViewRef.current = (appRef.current?.view as HTMLCanvasElement | undefined) ?? null;
  }, [layerOrder, referenceImages, role, selectedIds, selectedReferenceImageId]);

  useLayoutEffect(() => {
    headGlowAlwaysOnRef.current = headGlowAlwaysOn;
    stageDecoClickSelectRef.current = stageDecoClickSelect;
    lockedLayerIdsRef.current = lockedLayerIds;
    lockedReferenceImageIdsRef.current = lockedReferenceImageIds;
    stageScaleRef.current = stageScale;
    facingQuarterTurnsRef.current = facingQuarterTurns;
    sceneBuildConfigRef.current = {
      stageScale,
      facingQuarterTurns,
      bodyAnimationLabel
    };
  }, [bodyAnimationLabel, facingQuarterTurns, headGlowAlwaysOn, lockedLayerIds, lockedReferenceImageIds, stageDecoClickSelect, stageScale]);

  useLayoutEffect(() => {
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
      hoveredTarget: pinOutlineMode === 'off' ? null : (pinOutlineRef.current.hoveredTarget ?? null),
      activeTheme: pinOutlineTheme,
      secondaryOverlay: pinOutlineSecondaryOverlay,
      constrainPolygon: pinOutlineConstrainPolygon,
      outOfBoundsPinIds: pinOutlineOutOfBoundsPinIds,
      outOfBoundsEdgePinIds: pinOutlineOutOfBoundsEdgePinIds
    };
    if (pinOutlineMode === 'off') {
      pinOutlineDragRef.current = null;
    }
  }, [
    brushFillActive,
    brushFillBrushSize,
    brushFillMask,
    pinOutlineConstrainPolygon,
    pinOutlineDraft,
    pinOutlineMode,
    pinOutlineOutOfBoundsEdgePinIds,
    pinOutlineOutOfBoundsPinIds,
    pinOutlineSecondaryOverlay,
    pinOutlineTheme
  ]);

  useLayoutEffect(() => {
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
  }, [
    onBrushFillMaskChange,
    onClearSelection,
    onCollabCursorMove,
    onCollabDragPreview,
    onCommitDrag,
    onCommitReferenceImageDrag,
    onPinOutlineDraftChange,
    onSelectDecoration,
    onSelectMultipleDecorations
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

  const stageRuntimeRefs = useMemo<CompleteStageRuntimeRefs>(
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
    stageBuildGenerationRef,
    stageTeardownRef,
    lastPlaybackResetRef,
    sceneBuildConfigRef,
    stageRuntimeRefs,
    referenceImageOptions
  };
}
