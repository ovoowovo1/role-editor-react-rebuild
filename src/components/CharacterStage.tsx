import { useCallback, useEffect, useRef, useState } from 'react';
import { actorSceneKey } from '../lib/stage/characterStageHelpers';
import type { ReferenceImageLayer } from '../types/referenceImage';
import type { RoleDocument } from '../types/role';
import { StageViewport } from './character-stage/StageViewport';
import {
  useBodyAnimationPlayback,
  useDeferredStageSync,
  usePixiApplicationLifecycle,
  useStageDisplaySync,
  useStageSurfaceMetrics,
  useStageTransform
} from './character-stage/stageEffects';
import { normalizeStageConfig, useStageRuntimeController } from './character-stage/stageRuntimeController';
import { useStageSceneLifecycle } from './character-stage/stageSceneLifecycle';
import type {
  StageBrushFillConfig,
  StageCollabConfig,
  StageInteractionOptions,
  StageLocksConfig,
  StagePinOutlineConfig,
  StagePlaybackConfig,
  StageSelectionHandlers
} from './character-stage/types';

export interface CharacterStageProps {
  role: RoleDocument;
  selectedIds: string[];
  selectedReferenceImageId: string | null;
  referenceImages: ReferenceImageLayer[];
  layerOrder: string[];
  stageScale: number;
  facingQuarterTurns: number;
  playback: StagePlaybackConfig;
  options?: StageInteractionOptions;
  locks?: StageLocksConfig;
  brushFill?: StageBrushFillConfig;
  pinOutline?: StagePinOutlineConfig;
  collab?: StageCollabConfig;
  handlers: StageSelectionHandlers;
}

export function CharacterStage({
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
}: CharacterStageProps) {
  const { bodyAnimationLabel, bodyAnimationPlaying, bodyAnimationRestartKey } = playback;
  const {
    headGlowAlwaysOn,
    brushFillActive,
    brushFillMask,
    pinOutlineMode,
    pinOutlineDraft,
    pinOutlineTheme,
    pinOutlineSecondaryOverlay,
    pinOutlineConstrainPolygon,
    pinOutlineOutOfBoundsPinIds,
    pinOutlineOutOfBoundsEdgePinIds
  } = normalizeStageConfig({ options, locks, brushFill, pinOutline });
  const lockedReferenceImageIds = locks?.lockedReferenceImageIds;
  const motion = collab?.motion;
  const remotePeers = collab?.remotePeers;

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const stageBgRef = useRef<HTMLDivElement | null>(null);
  const [sceneVersion, setSceneVersion] = useState(0);
  const [sceneRebuildNonce, setSceneRebuildNonce] = useState(0);
  const requestSceneRebuild = useCallback(() => {
    setSceneRebuildNonce(version => version + 1);
  }, []);
  const actorPartsKey = actorSceneKey(role);
  const [sceneActorKey, setSceneActorKey] = useState(actorPartsKey);
  useEffect(() => {
    if (role.decorations.length === 0 && sceneActorKey !== actorPartsKey) {
      setSceneActorKey(actorPartsKey);
    }
  }, [actorPartsKey, role.decorations.length, sceneActorKey]);
  const effectiveSceneActorKey = role.decorations.length === 0 ? actorPartsKey : sceneActorKey;
  const sceneKey = `${sceneRebuildNonce}:${effectiveSceneActorKey}`;
  const { scheduleDeferredStageSync, cancelDeferredStageSync } = useDeferredStageSync();
  const stageRuntime = useStageRuntimeController({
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
  });
  const runtimeRefs = stageRuntime.stageRuntimeRefs;
  const { surfaceSize, viewportSize } = useStageSurfaceMetrics(viewportRef, runtimeRefs.sceneRef, stageScale);

  usePixiApplicationLifecycle({
    hostRef,
    appRef: stageRuntime.appRef,
    sceneRef: runtimeRefs.sceneRef,
    stageTeardownRef: stageRuntime.stageTeardownRef,
    cancelDeferredStageSync
  });

  useStageSceneLifecycle({
    appRef: stageRuntime.appRef,
    roleRef: runtimeRefs.roleRef,
    selectedIdsRef: runtimeRefs.selectedIdsRef,
    headGlowAlwaysOnRef: runtimeRefs.headGlowAlwaysOnRef,
    brushFillRef: runtimeRefs.brushFillRef,
    dragRef: runtimeRefs.dragRef,
    sceneRef: runtimeRefs.sceneRef,
    stageRuntimeRefs: runtimeRefs,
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
    runtimeRefs,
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
    sceneRef: runtimeRefs.sceneRef,
    lastPlaybackResetRef: stageRuntime.lastPlaybackResetRef,
    sceneVersion,
    bodyAnimationLabel,
    bodyAnimationPlaying,
    bodyAnimationRestartKey
  });
  useStageTransform(stageRuntime.appRef, runtimeRefs.sceneRef, stageScale, facingQuarterTurns);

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
