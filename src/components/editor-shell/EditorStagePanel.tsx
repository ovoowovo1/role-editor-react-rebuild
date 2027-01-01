import { lazy, Suspense, useMemo } from 'react';
import { DEFAULT_POSITION_RANGE } from '../../constants/editor';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { useLocale } from '../../i18n';
import { applyBlackAreaFillPreviewToRole, buildBlackAreaFillStageOverlay } from '../../lib/editor/blackAreaFillPreviewRole';
import { layerIdsForRole } from '../../lib/editor/layerOrdering';
import { applySoloVisibilityToRole, type ResolvedLayerViewState } from '../../lib/editor/layerViewState';
import { reconcileReferenceImageLayerOrder } from '../../lib/editor/referenceImageModel';
import type { CollabCursorPoint, DragPreview, PeerMotionSource, RemotePeerPresence } from '../../types/collab';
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

export function EditorStagePanel({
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
  const overlayConfig = buildBlackAreaFillStageOverlay(blackFillActive, shell.blackAreaFillDraft);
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
  const selectedDecoOnlyIds = editor.selectedDecorationIds.filter(id => id !== HEAD_LAYER_ID);
  const allSelectedRoleLocked = Boolean(lockedLayerIds?.size && selectedDecoOnlyIds.length > 0 && selectedDecoOnlyIds.every(id => lockedLayerIds.has(id)));
  const selectedReferenceImageLocked = Boolean(reference.selectedImage && lockedReferenceImageIds?.has(reference.selectedImage.id));
  const selectedRefImageId = reference.selectedImage?.id ?? null;

  const handleReferenceImageTransformChange = (patch: Parameters<ReferenceState['updateImage']>[1], commit?: boolean) => {
    if (!selectedRefImageId || selectedReferenceImageLocked) return;
    reference.updateImage(selectedRefImageId, patch, commit);
  };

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
            playback={{
              bodyAnimationLabel: shell.bodyAnimationLabel,
              bodyAnimationPlaying: shell.bodyAnimationPlaying,
              bodyAnimationRestartKey: shell.bodyAnimationRestartKey
            }}
            options={{
              headGlowAlwaysOn: shell.headGlowAlwaysOn,
              stageDecoClickSelect: shell.stageDecoClickSelect
            }}
            locks={{
              lockedLayerIds,
              lockedReferenceImageIds
            }}
            brushFill={{
              active: shell.brushFillActive,
              brushSize: shell.brushFillBrushSize,
              mask: shell.brushFillMask,
              onMaskChange: shell.setBrushFillMask
            }}
            pinOutline={{
              mode: activePinMode,
              draft: activePinDraft,
              theme: overlayConfig.theme,
              secondaryOverlay: overlayConfig.secondaryOverlay,
              constrainPolygon: overlayConfig.constrainPolygon,
              outOfBoundsPinIds: overlayConfig.outOfBoundsPinIds,
              outOfBoundsEdgePinIds: overlayConfig.outOfBoundsEdgePinIds,
              onDraftChange: activePinChange
            }}
            collab={{
              motion,
              remotePeers,
              onDragPreview: onCollabDragPreview,
              onCursorMove: onCollabCursorMove
            }}
            handlers={{
              onCommitDrag: editor.commitDrag,
              onCommitReferenceImageDrag,
              onSelectDecoration: editor.selectDecoration,
              onSelectMultipleDecorations: editor.selectMultipleDecorations,
              onClearSelection
            }}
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
        playback={{
          bodyAnimationLabel: shell.bodyAnimationLabel,
          bodyAnimationPlaying: shell.bodyAnimationPlaying,
          playbackToolVisible: shell.playbackToolVisible,
          onOpenWeaponAnimation: () => shell.setWeaponAnimationOpen(true),
          onStartWeaponAnimation: () => shell.setBodyAnimationPlaying(true),
          onStopWeaponAnimation: () => shell.setBodyAnimationPlaying(false),
          onRestartWeaponAnimation: shell.restartBodyAnimation,
          onTogglePlaybackTool: shell.togglePlaybackToolVisible
        }}
        stageOptions={{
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
        }}
        limits={{
          positionRange: editor.role.positionRange ?? DEFAULT_POSITION_RANGE,
          selectionScaleMin: editor.selectionScaleMin,
          selectionScaleMax: editor.selectionScaleMax,
          selectionRatioMin: editor.selectionRatioMin,
          selectionRatioMax: editor.selectionRatioMax
        }}
        transformHandlers={{
          onBeginTransient: editor.beginTransient,
          onCommitTransient: editor.commitTransient,
          onCancelTransient: editor.selectedDecorations.length ? editor.cancelTransient : undefined,
          onCancelSelection: onClearSelection,
          onTransformChange: editor.updateSelectedTransform
        }}
        mirrorActions={{
          onFlip: editor.flipSelected,
          onMirrorCopyHorizontal: editor.mirrorCopyHorizontalSelected,
          onMirrorCopyVertical: editor.mirrorCopyVerticalSelected,
          onCenterMirrorCopyHorizontal: editor.centerMirrorCopyHorizontalSelected,
          onCenterMirrorCopyVertical: editor.centerMirrorCopyVerticalSelected
        }}
        referenceImageHandlers={{
          onBeginTransform: reference.beginTransform,
          onCommitTransform: reference.commitTransform,
          onCancelTransform: reference.cancelTransform,
          onTransformChange: handleReferenceImageTransformChange
        }}
      />
    </section>
  );
}
