import { useCallback, useRef, useState } from 'react';
import type { BrushFillMask } from '../lib/conversion/brushFillToDeco';
import type { Vec2 } from '../lib/conversion/pinOutlineGeometry';
import {
  EMPTY_PIN_OUTLINE_DRAFT,
  type PinOutlineDraft,
  type PinOutlineDraftChangeOptions,
  type PinOutlineInteractionMode
} from '../types/pinOutline';
import { actorSceneKey } from '../lib/stage/characterStageHelpers';
import type { DragPreview, CollabCursorPoint, RemotePeerPresence } from '../types/collab';
import type { RoleDocument } from '../types/role';
import type { ReferenceImageLayer } from '../types/referenceImage';
import type {
  PinOutlineSecondaryOverlay,
  PinOutlineVisualTheme
} from './character-stage/types';
import {
  useBodyAnimationPlayback,
  useDeferredStageSync,
  usePixiApplicationLifecycle,
  useStageDisplaySync,
  useStageSurfaceMetrics,
  useStageTransform
} from './character-stage/stageEffects';
import { useStageRuntimeController } from './character-stage/stageRuntimeController';
import { useStageSceneLifecycle } from './character-stage/stageSceneLifecycle';
import { StageViewport } from './character-stage/StageViewport';

interface CharacterStageProps {
  role: RoleDocument;
  selectedIds: string[];
  selectedReferenceImageId: string | null;
  bodyAnimationLabel: string;
  bodyAnimationPlaying: boolean;
  bodyAnimationRestartKey: number;
  stageScale: number;
  facingQuarterTurns: number;
  onCommitDrag(selectionIds: readonly string[], dx: number, dy: number): void;
  referenceImages: ReferenceImageLayer[];
  layerOrder: string[];
  onCommitReferenceImageDrag(id: string, dx: number, dy: number): void;
  onSelectDecoration?(id: string, additive: boolean): void;
  onSelectMultipleDecorations?(ids: string[]): void;
  onClearSelection(): void;
  brushFillActive?: boolean;
  brushFillBrushSize?: number;
  brushFillMask?: BrushFillMask;
  pinOutlineMode?: PinOutlineInteractionMode;
  pinOutlineDraft?: PinOutlineDraft;
  pinOutlineTheme?: PinOutlineVisualTheme;
  pinOutlineSecondaryOverlay?: PinOutlineSecondaryOverlay | null;
  pinOutlineConstrainPolygon?: readonly Vec2[] | null;
  pinOutlineOutOfBoundsPinIds?: ReadonlySet<string>;
  pinOutlineOutOfBoundsEdgePinIds?: ReadonlySet<string>;
  headGlowAlwaysOn?: boolean;
  stageDecoClickSelect?: boolean;
  lockedLayerIds?: ReadonlySet<string>;
  lockedReferenceImageIds?: ReadonlySet<string>;
  onBrushFillMaskChange?(mask: BrushFillMask): void;
  onPinOutlineDraftChange?(draft: PinOutlineDraft, options?: PinOutlineDraftChangeOptions): void;
  motion?: import('../types/collab').PeerMotionSource;
  remotePeers?: readonly RemotePeerPresence[];
  onCollabDragPreview?(preview: DragPreview | null, cursor?: CollabCursorPoint | null): void;
  onCollabCursorMove?(point: CollabCursorPoint | null): void;
}

const EMPTY_BRUSH_FILL_MASK: BrushFillMask = { points: [] };

export function CharacterStage({
  role,
  selectedIds,
  selectedReferenceImageId,
  bodyAnimationLabel,
  bodyAnimationPlaying,
  bodyAnimationRestartKey,
  stageScale,
  facingQuarterTurns,
  onCommitDrag,
  referenceImages,
  layerOrder,
  onCommitReferenceImageDrag,
  onSelectDecoration,
  onSelectMultipleDecorations,
  onClearSelection,
  brushFillActive = false,
  brushFillBrushSize = 18,
  brushFillMask = EMPTY_BRUSH_FILL_MASK,
  pinOutlineMode = 'off',
  pinOutlineDraft = EMPTY_PIN_OUTLINE_DRAFT,
  pinOutlineTheme = 'outline',
  pinOutlineSecondaryOverlay = null,
  pinOutlineConstrainPolygon = null,
  pinOutlineOutOfBoundsPinIds,
  pinOutlineOutOfBoundsEdgePinIds,
  headGlowAlwaysOn = false,
  stageDecoClickSelect = true,
  lockedLayerIds,
  lockedReferenceImageIds,
  onBrushFillMaskChange,
  onPinOutlineDraftChange,
  motion,
  remotePeers,
  onCollabDragPreview,
  onCollabCursorMove
}: CharacterStageProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const stageBgRef = useRef<HTMLDivElement | null>(null);
  const [sceneVersion, setSceneVersion] = useState(0);
  const [sceneRebuildNonce, setSceneRebuildNonce] = useState(0);
  const requestSceneRebuild = useCallback(() => {
    setSceneRebuildNonce((version) => version + 1);
  }, []);
  const actorPartsKey = actorSceneKey(role);
  const sceneActorKeyRef = useRef(actorPartsKey);
  if (role.decorations.length === 0 && sceneActorKeyRef.current !== actorPartsKey) {
    sceneActorKeyRef.current = actorPartsKey;
  }
  const sceneKey = `${sceneRebuildNonce}:${sceneActorKeyRef.current}`;
  const { scheduleDeferredStageSync, cancelDeferredStageSync } = useDeferredStageSync();
  const stageRuntime = useStageRuntimeController({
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
    pinOutlineTheme,
    pinOutlineSecondaryOverlay,
    pinOutlineConstrainPolygon,
    pinOutlineOutOfBoundsPinIds,
    pinOutlineOutOfBoundsEdgePinIds,
    headGlowAlwaysOn,
    stageDecoClickSelect,
    lockedLayerIds,
    lockedReferenceImageIds,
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
  });
  const { surfaceSize, viewportSize } = useStageSurfaceMetrics(
    viewportRef,
    stageRuntime.sceneRef,
    stageScale
  );

  usePixiApplicationLifecycle({
    hostRef,
    appRef: stageRuntime.appRef,
    sceneRef: stageRuntime.sceneRef,
    stageTeardownRef: stageRuntime.stageTeardownRef,
    cancelDeferredStageSync
  });

  useStageSceneLifecycle({
    appRef: stageRuntime.appRef,
    roleRef: stageRuntime.roleRef,
    selectedIdsRef: stageRuntime.selectedIdsRef,
    headGlowAlwaysOnRef: stageRuntime.headGlowAlwaysOnRef,
    brushFillRef: stageRuntime.brushFillRef,
    dragRef: stageRuntime.dragRef,
    sceneRef: stageRuntime.sceneRef,
    stageRuntimeRefs: stageRuntime.stageRuntimeRefs,
    stageBuildGenerationRef: stageRuntime.stageBuildGenerationRef,
    stageTeardownRef: stageRuntime.stageTeardownRef,
    sceneBuildConfigRef: stageRuntime.sceneBuildConfigRef,
    hostRef,
    stageBgRef,
    referenceImageOptions: stageRuntime.referenceImageOptions,
    sceneKey,
    cancelDeferredStageSync,
    setSceneVersion
  });

  useStageDisplaySync({
    role,
    actorPartsKey,
    onRequestSceneRebuild: requestSceneRebuild,
    selectedIds,
    brushFillActive,
    brushFillMask,
    pinOutlineMode,
    pinOutlineDraft,
    pinOutlineTheme,
    pinOutlineSecondaryOverlay,
    pinOutlineConstrainPolygon,
    pinOutlineOutOfBoundsPinIds,
    pinOutlineOutOfBoundsEdgePinIds,
    stageScale,
    facingQuarterTurns,
    sceneVersion,
    appRef: stageRuntime.appRef,
    roleRef: stageRuntime.roleRef,
    selectedIdsRef: stageRuntime.selectedIdsRef,
    layerOrderRef: stageRuntime.layerOrderRef,
    headGlowAlwaysOnRef: stageRuntime.headGlowAlwaysOnRef,
    sceneRef: stageRuntime.sceneRef,
    dragRef: stageRuntime.dragRef,
    brushDrawRef: stageRuntime.brushDrawRef,
    pinOutlineRef: stageRuntime.pinOutlineRef,
    pinOutlineDragRef: stageRuntime.pinOutlineDragRef,
    headGlowAlwaysOn,
    referenceImages,
    lockedReferenceImageIds,
    layerOrder,
    motion,
    remotePeers,
    referenceImageOptions: stageRuntime.referenceImageOptions,
    scheduleDeferredStageSync,
    cancelDeferredStageSync
  });

  useBodyAnimationPlayback({
    appRef: stageRuntime.appRef,
    hostRef,
    sceneRef: stageRuntime.sceneRef,
    lastPlaybackResetRef: stageRuntime.lastPlaybackResetRef,
    sceneVersion,
    bodyAnimationLabel,
    bodyAnimationPlaying,
    bodyAnimationRestartKey
  });
  useStageTransform(stageRuntime.appRef, stageRuntime.sceneRef, stageScale, facingQuarterTurns);

  return (
    <StageViewport
      viewportRef={viewportRef}
      hostRef={hostRef}
      stageBgRef={stageBgRef}
      surfaceSize={surfaceSize}
      viewportSize={viewportSize}
      stageScale={stageScale}
    />
  );
}
