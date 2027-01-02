import { lazy, Suspense, useMemo } from 'react';
import { DEFAULT_POSITION_RANGE } from '../../constants/editor';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { useStableController } from '../../hooks/useStableController';
import { useLocale } from '../../i18n';
import { applyBlackAreaFillPreviewToRole, buildBlackAreaFillStageOverlay } from '../../lib/editor/blackAreaFillPreviewRole';
import { layerIdsForRole } from '../../lib/editor/layerOrdering';
import { applySoloVisibilityToRole, type ResolvedLayerViewState } from '../../lib/editor/layerViewState';
import { reconcileReferenceImageLayerOrder } from '../../lib/editor/referenceImageModel';
import { useOptionalShellUiState } from '../../store/editorStoresContext';
import type { CollabCursorPoint, DragPreview, PeerMotionSource, RemotePeerPresence } from '../../types/collab';
import { EditControls } from '../EditControls';
import { ErrorBoundary } from '../ErrorBoundary';
import type { EditorApi, ReferenceState, ShellState } from './types';

const CharacterStage = lazy(async () => import('../CharacterStage').then(module => ({ default: module.CharacterStage })));

interface EditorStagePanelProps {
  editor: EditorApi;
  shell?: ShellState;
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
  shell: shellProp,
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
  const contextShell = useOptionalShellUiState();
  const shell = shellProp ?? contextShell;
  if (!shell) {
    throw new Error('EditorStagePanel requires either a shell prop or EditorStoresProvider');
  }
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

  const panelHandlers = useStableController(
    {
      editor,
      shell,
      reference,
      onClearSelection,
      onCommitReferenceImageDrag,
      selectedRefImageId,
      selectedReferenceImageLocked
    },
    get => ({
      stageHandlers: {
        onCommitDrag: (...args: Parameters<EditorApi['commitDrag']>) => get().editor.commitDrag(...args),
        onCommitReferenceImageDrag: (id: string, dx: number, dy: number) => get().onCommitReferenceImageDrag(id, dx, dy),
        onSelectDecoration: (id: string, additive?: boolean) => get().editor.selectDecoration(id, additive),
        onSelectMultipleDecorations: (ids: string[]) => get().editor.selectMultipleDecorations(ids),
        onClearSelection: () => get().onClearSelection()
      },
      playbackActions: {
        onOpenWeaponAnimation: () => get().shell.setWeaponAnimationOpen(true),
        onStartWeaponAnimation: () => get().shell.setBodyAnimationPlaying(true),
        onStopWeaponAnimation: () => get().shell.setBodyAnimationPlaying(false),
        onRestartWeaponAnimation: () => get().shell.restartBodyAnimation(),
        onTogglePlaybackTool: () => get().shell.togglePlaybackToolVisible()
      },
      stageOptionActions: {
        onFaceRotate: () => get().shell.rotateFacing(),
        onToggleHeadGlowAlwaysOn: () => get().shell.toggleHeadGlowAlwaysOn(),
        onToggleStageDecoClickSelect: () => get().shell.toggleStageDecoClickSelect(),
        onStageScaleChange: (scale: number) => get().editor.setStageScale(scale)
      },
      transformHandlers: {
        onBeginTransient: (preview?: boolean) => get().editor.beginTransient(preview),
        onCommitTransient: () => get().editor.commitTransient(),
        onCancelTransient: () => get().editor.cancelTransient(),
        onCancelSelection: () => get().onClearSelection(),
        onTransformChange: (...args: Parameters<EditorApi['updateSelectedTransform']>) => get().editor.updateSelectedTransform(...args)
      },
      transformHandlersWithoutCancel: {
        onBeginTransient: (preview?: boolean) => get().editor.beginTransient(preview),
        onCommitTransient: () => get().editor.commitTransient(),
        onCancelTransient: undefined,
        onCancelSelection: () => get().onClearSelection(),
        onTransformChange: (...args: Parameters<EditorApi['updateSelectedTransform']>) => get().editor.updateSelectedTransform(...args)
      },
      mirrorActions: {
        onFlip: () => get().editor.flipSelected(),
        onMirrorCopyHorizontal: () => get().editor.mirrorCopyHorizontalSelected(),
        onMirrorCopyVertical: () => get().editor.mirrorCopyVerticalSelected(),
        onCenterMirrorCopyHorizontal: () => get().editor.centerMirrorCopyHorizontalSelected(),
        onCenterMirrorCopyVertical: () => get().editor.centerMirrorCopyVerticalSelected()
      },
      referenceImageHandlers: {
        onBeginTransform: () => get().reference.beginTransform(),
        onCommitTransform: () => get().reference.commitTransform(),
        onCancelTransform: () => get().reference.cancelTransform(),
        onTransformChange: (patch: Parameters<ReferenceState['updateImage']>[1], commit?: boolean) => {
          const { selectedRefImageId: refId, selectedReferenceImageLocked: locked, reference: refState } = get();
          if (!refId || locked) return;
          refState.updateImage(refId, patch, commit);
        }
      }
    })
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
            handlers={panelHandlers.stageHandlers}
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
          ...panelHandlers.playbackActions
        }}
        stageOptions={{
          headGlowAlwaysOn: shell.headGlowAlwaysOn,
          stageDecoClickSelect: shell.stageDecoClickSelect,
          facingQuarterTurns: shell.facingQuarterTurns,
          stageScale: editor.stageScale,
          stageMinScale: editor.stageMinScale,
          stageMaxScale: editor.stageMaxScale,
          ...panelHandlers.stageOptionActions
        }}
        limits={{
          positionRange: editor.role.positionRange ?? DEFAULT_POSITION_RANGE,
          selectionScaleMin: editor.selectionScaleMin,
          selectionScaleMax: editor.selectionScaleMax,
          selectionRatioMin: editor.selectionRatioMin,
          selectionRatioMax: editor.selectionRatioMax
        }}
        transformHandlers={editor.selectedDecorations.length ? panelHandlers.transformHandlers : panelHandlers.transformHandlersWithoutCancel}
        mirrorActions={panelHandlers.mirrorActions}
        referenceImageHandlers={panelHandlers.referenceImageHandlers}
      />
    </section>
  );
}
