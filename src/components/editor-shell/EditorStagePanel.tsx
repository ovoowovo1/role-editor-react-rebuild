import { Suspense, lazy, memo, useMemo } from 'react';
import { DEFAULT_POSITION_RANGE } from '../../constants/editor';
import { validateDumpInsideTarget } from '../../lib/conversion/blackAreaFillGeometry';
import { replaceDecorationGroupBatchIntoRole } from '../../lib/editor/editorImportMerge';
import { settingsForScope } from '../../lib/editor/editorInsertSettings';
import { reconcileReferenceImageLayerOrder } from '../../lib/editor/referenceImageModel';
import { layerIdsForRole } from '../../lib/editor/layerOrdering';
import type { DragPreview, CollabCursorPoint, RemotePeerPresence } from '../../types/collab';
import type { useRoleEditor } from '../../hooks/useRoleEditor';
import { EditControls } from '../EditControls';
import type { useEditorShellUiState } from './useEditorShellUiState';
import type { useReferenceImageLayers } from '../../hooks/useReferenceImageLayers';

const CharacterStage = lazy(async () => import('../CharacterStage').then((module) => ({ default: module.CharacterStage })));

type EditorApi = ReturnType<typeof useRoleEditor>;
type ShellState = ReturnType<typeof useEditorShellUiState>;
type ReferenceState = ReturnType<typeof useReferenceImageLayers>;

interface EditorStagePanelProps {
  editor: EditorApi;
  shell: ShellState;
  reference: ReferenceState;
  onClearSelection(): void;
  onCommitReferenceImageDrag(id: string, dx: number, dy: number): void;
  motion?: import('../../types/collab').PeerMotionSource;
  remotePeers?: readonly RemotePeerPresence[];
  onCollabDragPreview?(preview: DragPreview | null, cursor?: CollabCursorPoint | null): void;
  onCollabCursorMove?(point: CollabCursorPoint | null): void;
}

export const EditorStagePanel = memo(function EditorStagePanel({ editor, shell, reference, onClearSelection, onCommitReferenceImageDrag, motion, remotePeers, onCollabDragPreview, onCollabCursorMove }: EditorStagePanelProps) {
  const blackFillActive = shell.blackAreaFillMode !== 'off';
  const containment = useMemo(
    () => (blackFillActive
      ? validateDumpInsideTarget(shell.blackAreaFillDraft.target, shell.blackAreaFillDraft.dump)
      : null),
    [blackFillActive, shell.blackAreaFillDraft.dump, shell.blackAreaFillDraft.target]
  );
  const activePinMode = blackFillActive ? shell.blackAreaFillMode : shell.pinOutlineMode;
  const activePinDraft = blackFillActive ? shell.blackAreaFillActiveZoneDraft : shell.pinOutlineDraft;
  const editingDumpZone = blackFillActive && shell.blackAreaFillDraft.activeZone === 'dump';
  const activePinTheme = blackFillActive
    ? (editingDumpZone ? 'blackDump' : 'blackTarget')
    : 'outline';
  const secondaryOverlay = blackFillActive
    ? (editingDumpZone
        ? {
            draft: shell.blackAreaFillInactiveZoneDraft,
            theme: 'blackTarget' as const
          }
        : {
            draft: shell.blackAreaFillInactiveZoneDraft,
            theme: 'blackDump' as const,
            outOfBoundsPinIds: containment?.outOfBoundsPinIds,
            outOfBoundsEdgePinIds: containment?.outOfBoundsEdgePinIds
          })
    : null;
  const pinOutlineConstrainPolygon = editingDumpZone
    ? (containment?.targetClosed ? containment.targetPolygon : [])
    : null;
  const pinOutlineOutOfBoundsPinIds = editingDumpZone ? containment?.outOfBoundsPinIds : undefined;
  const pinOutlineOutOfBoundsEdgePinIds = editingDumpZone ? containment?.outOfBoundsEdgePinIds : undefined;
  const activePinChange = blackFillActive ? shell.updateBlackAreaFillActiveZoneDraft : shell.setPinOutlineDraft;

  const stageRole = useMemo(() => {
    const preview = shell.blackAreaFillPreview;
    if (!preview || preview.decorations.length === 0) return editor.role;
    const settings=editor.insertDraftSettings;
    return replaceDecorationGroupBatchIntoRole(editor.role,preview.hideGroupId,preview.decorations,'',
      settingsForScope(settings,settings.scopes.mergeBatch))?.role ?? editor.role;
  }, [editor.role, editor.insertDraftSettings, shell.blackAreaFillPreview]);
  const stageOrder=useMemo(()=>stageRole===editor.role?reference.layerOrder:
    reconcileReferenceImageLayerOrder(reference.layerOrder,layerIdsForRole(stageRole).reverse(),
      new Set(reference.images.map(image=>image.id))),
    [stageRole,editor.role,reference.layerOrder,reference.images]);

  return (
    <section className="edit-block">
      <Suspense fallback={<div className="stage-panel" />}>
        <CharacterStage
          role={stageRole}
          selectedIds={editor.selectedDecorationIds}
          selectedReferenceImageId={reference.selectedId}
          bodyAnimationLabel={shell.bodyAnimationLabel}
          bodyAnimationPlaying={shell.bodyAnimationPlaying}
          bodyAnimationRestartKey={shell.bodyAnimationRestartKey}
          stageScale={editor.stageScale}
          facingQuarterTurns={shell.facingQuarterTurns}
          onCommitDrag={editor.commitDrag}
          referenceImages={reference.images}
          layerOrder={stageOrder}
          onCommitReferenceImageDrag={onCommitReferenceImageDrag}
          onSelectDecoration={editor.selectDecoration}
          onSelectMultipleDecorations={editor.selectMultipleDecorations}
          onClearSelection={onClearSelection}
          brushFillActive={shell.brushFillActive}
          brushFillBrushSize={shell.brushFillBrushSize}
          brushFillMask={shell.brushFillMask}
          pinOutlineMode={activePinMode}
          pinOutlineDraft={activePinDraft}
          pinOutlineTheme={activePinTheme}
          pinOutlineSecondaryOverlay={secondaryOverlay}
          pinOutlineConstrainPolygon={pinOutlineConstrainPolygon}
          pinOutlineOutOfBoundsPinIds={pinOutlineOutOfBoundsPinIds}
          pinOutlineOutOfBoundsEdgePinIds={pinOutlineOutOfBoundsEdgePinIds}
          headGlowAlwaysOn={shell.headGlowAlwaysOn}
          onBrushFillMaskChange={shell.setBrushFillMask}
          onPinOutlineDraftChange={activePinChange}
          motion={motion}
          remotePeers={remotePeers}
          onCollabDragPreview={onCollabDragPreview}
          onCollabCursorMove={onCollabCursorMove}
        />
      </Suspense>
      <EditControls
        disabled={!editor.selectedDecorationIds.length}
        faceAlwaysEnabled
        bodyAnimationLabel={shell.bodyAnimationLabel}
        bodyAnimationPlaying={shell.bodyAnimationPlaying}
        playbackToolVisible={shell.playbackToolVisible}
        headGlowAlwaysOn={shell.headGlowAlwaysOn}
        facingQuarterTurns={shell.facingQuarterTurns}
        editValues={editor.editValues}
        referenceImage={reference.selectedImage}
        stageScale={editor.stageScale}
        positionRange={editor.role.positionRange ?? DEFAULT_POSITION_RANGE}
        stageMinScale={editor.stageMinScale}
        stageMaxScale={editor.stageMaxScale}
        selectionScaleMin={editor.selectionScaleMin}
        selectionScaleMax={editor.selectionScaleMax}
        selectionRatioMin={editor.selectionRatioMin}
        selectionRatioMax={editor.selectionRatioMax}
        onBeginTransient={editor.beginTransient}
        onCommitTransient={editor.commitTransient}
        onCancelTransient={editor.selectedDecorations.length ? editor.cancelTransient : undefined}
        onCancelSelection={onClearSelection}
        onTransformChange={editor.updateSelectedTransform}
        onFlip={editor.flipSelected}
        onMirrorCopyHorizontal={editor.mirrorCopyHorizontalSelected}
        onMirrorCopyVertical={editor.mirrorCopyVerticalSelected}
        onCenterMirrorCopyHorizontal={editor.centerMirrorCopyHorizontalSelected}
        onCenterMirrorCopyVertical={editor.centerMirrorCopyVerticalSelected}
        onFaceRotate={shell.rotateFacing}
        onOpenWeaponAnimation={() => shell.setWeaponAnimationOpen(true)}
        onStartWeaponAnimation={() => shell.setBodyAnimationPlaying(true)}
        onStopWeaponAnimation={() => shell.setBodyAnimationPlaying(false)}
        onRestartWeaponAnimation={shell.restartBodyAnimation}
        onTogglePlaybackTool={shell.togglePlaybackToolVisible}
        onToggleHeadGlowAlwaysOn={shell.toggleHeadGlowAlwaysOn}
        onStageScaleChange={editor.setStageScale}
        onReferenceImageBeginTransform={reference.beginTransform}
        onReferenceImageCommitTransform={reference.commitTransform}
        onReferenceImageTransformChange={(patch, commit) => {
          if (!reference.selectedImage) return;
          reference.updateImage(reference.selectedImage.id, patch, commit);
        }}
      />
    </section>
  );
});
