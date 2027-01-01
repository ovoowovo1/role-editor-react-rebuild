import { Suspense, lazy, memo, useCallback, useMemo } from 'react';
import { DEFAULT_POSITION_RANGE } from '../../constants/editor';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { applyBlackAreaFillPreviewToRole, buildBlackAreaFillStageOverlay } from '../../lib/editor/blackAreaFillPreviewRole';
import { reconcileReferenceImageLayerOrder } from '../../lib/editor/referenceImageModel';
import { layerIdsForRole } from '../../lib/editor/layerOrdering';
import type { DragPreview, CollabCursorPoint, PeerMotionSource, RemotePeerPresence } from '../../types/collab';
import { applySoloVisibilityToRole, type ResolvedLayerViewState } from '../../lib/editor/layerViewState';
import { useLocale } from '../../i18n';
import { EditControls } from '../EditControls';
import { ErrorBoundary } from '../ErrorBoundary';
import type { EditorApi, ReferenceState, ShellState } from './types';

const CharacterStage = lazy(async () => import('../CharacterStage').then(module => ({ default: module.CharacterStage })));

interface EditorStagePanelProps {
  editor: EditorApi;
  shell: ShellState;
  reference: ReferenceState;
  layerView?: ResolvedLayerViewState;
  onClearSelection(): void;
  onCommitReferenceImageDrag(id: string, dx: number, dy: number): void;
  motion?: PeerMotionSource;
  remotePeers?: readonly RemotePeerPresence[];
  onCollabDragPreview?(preview: DragPreview | null, cursor?: CollabCursorPoint | null): void;
  onCollabCursorMove?(point: CollabCursorPoint | null): void;
}

export const EditorStagePanel = memo(function EditorStagePanel({
  editor,
  shell,
  reference,
  layerView,
  onClearSelection,
  onCommitReferenceImageDrag,
  motion,
  remotePeers,
  onCollabDragPreview,
  onCollabCursorMove
}: EditorStagePanelProps) {
  useLocale();
  const blackFillActive = shell.blackAreaFillMode !== 'off';
  const overlayConfig = useMemo(() => buildBlackAreaFillStageOverlay(blackFillActive, shell.blackAreaFillDraft), [blackFillActive, shell.blackAreaFillDraft]);
  const activePinMode = blackFillActive ? shell.blackAreaFillMode : shell.pinOutlineMode;
  const activePinDraft = blackFillActive ? shell.blackAreaFillActiveZoneDraft : shell.pinOutlineDraft;
  const activePinChange = blackFillActive ? shell.updateBlackAreaFillActiveZoneDraft : shell.setPinOutlineDraft;

  const isSoloActive = layerView?.isSoloActive ?? false;
  const effectiveSoloLayerIds = layerView?.effectiveSoloLayerIds;
  const forcedVisibleSoloLayerIds = layerView?.forcedVisibleSoloLayerIds;
  const soloStageRole = useMemo(
    () =>
      isSoloActive && effectiveSoloLayerIds && forcedVisibleSoloLayerIds
        ? applySoloVisibilityToRole(editor.role, {
            isSoloActive,
            effectiveSoloLayerIds,
            forcedVisibleSoloLayerIds
          })
        : editor.role,
    [editor.role, effectiveSoloLayerIds, forcedVisibleSoloLayerIds, isSoloActive]
  );
  const stageRole = useMemo(
    () => applyBlackAreaFillPreviewToRole(soloStageRole, shell.blackAreaFillPreview, editor.insertDraftSettings),
    [soloStageRole, editor.insertDraftSettings, shell.blackAreaFillPreview]
  );
  const stageOrder = useMemo(
    () =>
      stageRole === soloStageRole
        ? reference.layerOrder
        : reconcileReferenceImageLayerOrder(reference.layerOrder, layerIdsForRole(stageRole).reverse(), new Set(reference.images.map(image => image.id))),
    [stageRole, soloStageRole, reference.layerOrder, reference.images]
  );

  const lockedLayerIds = layerView?.effectiveLockedLayerIds;
  const lockedReferenceImageIds = layerView?.activeLockedReferenceImageIds;
  const selectedDecoOnlyIds = useMemo(() => editor.selectedDecorationIds.filter(id => id !== HEAD_LAYER_ID), [editor.selectedDecorationIds]);
  const allSelectedRoleLocked = Boolean(lockedLayerIds?.size && selectedDecoOnlyIds.length > 0 && selectedDecoOnlyIds.every(id => lockedLayerIds.has(id)));
  const selectedReferenceImageLocked = Boolean(reference.selectedImage && lockedReferenceImageIds?.has(reference.selectedImage.id));
  const handleOpenWeaponAnimation = useCallback(() => shell.setWeaponAnimationOpen(true), [shell.setWeaponAnimationOpen]);
  const handleStartWeaponAnimation = useCallback(() => shell.setBodyAnimationPlaying(true), [shell.setBodyAnimationPlaying]);
  const handleStopWeaponAnimation = useCallback(() => shell.setBodyAnimationPlaying(false), [shell.setBodyAnimationPlaying]);
  const selectedRefImageId = reference.selectedImage?.id ?? null;
  const handleReferenceImageTransformChange = useCallback(
    (patch: Parameters<ReferenceState['updateImage']>[1], commit?: boolean) => {
      if (!selectedRefImageId || selectedReferenceImageLocked) return;
      reference.updateImage(selectedRefImageId, patch, commit);
    },
    [reference.updateImage, selectedRefImageId, selectedReferenceImageLocked]
  );

  const stagePlayback = useMemo(
    () => ({
      bodyAnimationLabel: shell.bodyAnimationLabel,
      bodyAnimationPlaying: shell.bodyAnimationPlaying,
      bodyAnimationRestartKey: shell.bodyAnimationRestartKey
    }),
    [shell.bodyAnimationLabel, shell.bodyAnimationPlaying, shell.bodyAnimationRestartKey]
  );

  const stageOptions = useMemo(
    () => ({
      headGlowAlwaysOn: shell.headGlowAlwaysOn,
      stageDecoClickSelect: shell.stageDecoClickSelect
    }),
    [shell.headGlowAlwaysOn, shell.stageDecoClickSelect]
  );

  const stageLocks = useMemo(
    () => ({
      lockedLayerIds,
      lockedReferenceImageIds
    }),
    [lockedLayerIds, lockedReferenceImageIds]
  );

  const stageBrushFill = useMemo(
    () => ({
      active: shell.brushFillActive,
      brushSize: shell.brushFillBrushSize,
      mask: shell.brushFillMask,
      onMaskChange: shell.setBrushFillMask
    }),
    [shell.brushFillActive, shell.brushFillBrushSize, shell.brushFillMask, shell.setBrushFillMask]
  );

  const stagePinOutline = useMemo(
    () => ({
      mode: activePinMode,
      draft: activePinDraft,
      theme: overlayConfig.theme,
      secondaryOverlay: overlayConfig.secondaryOverlay,
      constrainPolygon: overlayConfig.constrainPolygon,
      outOfBoundsPinIds: overlayConfig.outOfBoundsPinIds,
      outOfBoundsEdgePinIds: overlayConfig.outOfBoundsEdgePinIds,
      onDraftChange: activePinChange
    }),
    [activePinChange, activePinDraft, activePinMode, overlayConfig]
  );

  const stageCollab = useMemo(
    () => ({
      motion,
      remotePeers,
      onDragPreview: onCollabDragPreview,
      onCursorMove: onCollabCursorMove
    }),
    [motion, onCollabCursorMove, onCollabDragPreview, remotePeers]
  );

  const stageHandlers = useMemo(
    () => ({
      onCommitDrag: editor.commitDrag,
      onCommitReferenceImageDrag,
      onSelectDecoration: editor.selectDecoration,
      onSelectMultipleDecorations: editor.selectMultipleDecorations,
      onClearSelection
    }),
    [editor.commitDrag, editor.selectDecoration, editor.selectMultipleDecorations, onClearSelection, onCommitReferenceImageDrag]
  );

  const editPlayback = useMemo(
    () => ({
      bodyAnimationLabel: shell.bodyAnimationLabel,
      bodyAnimationPlaying: shell.bodyAnimationPlaying,
      playbackToolVisible: shell.playbackToolVisible,
      onOpenWeaponAnimation: handleOpenWeaponAnimation,
      onStartWeaponAnimation: handleStartWeaponAnimation,
      onStopWeaponAnimation: handleStopWeaponAnimation,
      onRestartWeaponAnimation: shell.restartBodyAnimation,
      onTogglePlaybackTool: shell.togglePlaybackToolVisible
    }),
    [
      handleOpenWeaponAnimation,
      handleStartWeaponAnimation,
      handleStopWeaponAnimation,
      shell.bodyAnimationLabel,
      shell.bodyAnimationPlaying,
      shell.playbackToolVisible,
      shell.restartBodyAnimation,
      shell.togglePlaybackToolVisible
    ]
  );

  const editStageOptions = useMemo(
    () => ({
      headGlowAlwaysOn: shell.headGlowAlwaysOn,
      stageDecoClickSelect: shell.stageDecoClickSelect,
      facingQuarterTurns: shell.facingQuarterTurns,
      stageScale: editor.stageScale,
      stageMinScale: editor.stageMinScale,
      stageMaxScale: editor.stageMaxScale,
      onFaceRotate: shell.rotateFacing,
      onToggleHeadGlowAlwaysOn: shell.toggleHeadGlowAlwaysOn,
      onToggleStageDecoClickSelect: shell.toggleStageDecoClickSelect,
      onStageScaleChange: editor.setStageScale
    }),
    [
      editor.setStageScale,
      editor.stageMaxScale,
      editor.stageMinScale,
      editor.stageScale,
      shell.facingQuarterTurns,
      shell.headGlowAlwaysOn,
      shell.rotateFacing,
      shell.stageDecoClickSelect,
      shell.toggleHeadGlowAlwaysOn,
      shell.toggleStageDecoClickSelect
    ]
  );

  const editLimits = useMemo(
    () => ({
      positionRange: editor.role.positionRange ?? DEFAULT_POSITION_RANGE,
      selectionScaleMin: editor.selectionScaleMin,
      selectionScaleMax: editor.selectionScaleMax,
      selectionRatioMin: editor.selectionRatioMin,
      selectionRatioMax: editor.selectionRatioMax
    }),
    [editor.role.positionRange, editor.selectionRatioMax, editor.selectionRatioMin, editor.selectionScaleMax, editor.selectionScaleMin]
  );

  const editTransformHandlers = useMemo(
    () => ({
      onBeginTransient: editor.beginTransient,
      onCommitTransient: editor.commitTransient,
      onCancelTransient: editor.selectedDecorations.length ? editor.cancelTransient : undefined,
      onCancelSelection: onClearSelection,
      onTransformChange: editor.updateSelectedTransform
    }),
    [editor.beginTransient, editor.cancelTransient, editor.commitTransient, editor.selectedDecorations.length, editor.updateSelectedTransform, onClearSelection]
  );

  const editMirrorActions = useMemo(
    () => ({
      onFlip: editor.flipSelected,
      onMirrorCopyHorizontal: editor.mirrorCopyHorizontalSelected,
      onMirrorCopyVertical: editor.mirrorCopyVerticalSelected,
      onCenterMirrorCopyHorizontal: editor.centerMirrorCopyHorizontalSelected,
      onCenterMirrorCopyVertical: editor.centerMirrorCopyVerticalSelected
    }),
    [
      editor.centerMirrorCopyHorizontalSelected,
      editor.centerMirrorCopyVerticalSelected,
      editor.flipSelected,
      editor.mirrorCopyHorizontalSelected,
      editor.mirrorCopyVerticalSelected
    ]
  );

  const editReferenceImageHandlers = useMemo(
    () => ({
      onBeginTransform: reference.beginTransform,
      onCommitTransform: reference.commitTransform,
      onCancelTransform: reference.cancelTransform,
      onTransformChange: handleReferenceImageTransformChange
    }),
    [handleReferenceImageTransformChange, reference.beginTransform, reference.cancelTransform, reference.commitTransform]
  );

  return (
    <section className="edit-block">
      <ErrorBoundary scope="panel">
        <Suspense fallback={<div className="stage-panel" />}>
          <CharacterStage
            role={stageRole}
            selectedIds={editor.selectedDecorationIds}
            selectedReferenceImageId={reference.selectedId}
            referenceImages={reference.images}
            layerOrder={stageOrder}
            stageScale={editor.stageScale}
            facingQuarterTurns={shell.facingQuarterTurns}
            playback={stagePlayback}
            options={stageOptions}
            locks={stageLocks}
            brushFill={stageBrushFill}
            pinOutline={stagePinOutline}
            collab={stageCollab}
            handlers={stageHandlers}
          />
        </Suspense>
      </ErrorBoundary>
      <EditControls
        disabled={!editor.selectedDecorationIds.length}
        transformDisabled={selectedDecoOnlyIds.length === 0}
        selectionLocked={allSelectedRoleLocked}
        referenceImageLocked={selectedReferenceImageLocked}
        faceAlwaysEnabled
        editValues={editor.editValues}
        referenceImage={reference.selectedImage}
        playback={editPlayback}
        stageOptions={editStageOptions}
        limits={editLimits}
        transformHandlers={editTransformHandlers}
        mirrorActions={editMirrorActions}
        referenceImageHandlers={editReferenceImageHandlers}
      />
    </section>
  );
});
