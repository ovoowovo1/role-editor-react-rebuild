import { Suspense, lazy, memo, useCallback, useMemo } from 'react';
import { DEFAULT_POSITION_RANGE } from '../../constants/editor';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { validateDumpsInsideTarget } from '../../lib/conversion/blackAreaFillGeometry';
import { getActiveDumpIndex, getDumpDrafts } from '../../types/blackAreaFill';
import { replaceDecorationGroupBatchIntoRole } from '../../lib/editor/editorImportMerge';
import { settingsForScope } from '../../lib/editor/editorInsertSettings';
import { reconcileReferenceImageLayerOrder } from '../../lib/editor/referenceImageModel';
import { layerIdsForRole } from '../../lib/editor/layerOrdering';
import type { DragPreview, CollabCursorPoint, RemotePeerPresence } from '../../types/collab';
import { applySoloVisibilityToRole, type ResolvedLayerViewState } from '../../lib/editor/layerViewState';
import type { useRoleEditor } from '../../hooks/useRoleEditor';
import { useLocale } from '../../i18n';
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
  layerView?: ResolvedLayerViewState;
  onClearSelection(): void;
  onCommitReferenceImageDrag(id: string, dx: number, dy: number): void;
  motion?: import('../../types/collab').PeerMotionSource;
  remotePeers?: readonly RemotePeerPresence[];
  onCollabDragPreview?(preview: DragPreview | null, cursor?: CollabCursorPoint | null): void;
  onCollabCursorMove?(point: CollabCursorPoint | null): void;
}

export const EditorStagePanel = memo(function EditorStagePanel({ editor, shell, reference, layerView, onClearSelection, onCommitReferenceImageDrag, motion, remotePeers, onCollabDragPreview, onCollabCursorMove }: EditorStagePanelProps) {
  useLocale();
  const blackFillActive = shell.blackAreaFillMode !== 'off';
  const dumpDrafts = useMemo(
    () => getDumpDrafts(shell.blackAreaFillDraft),
    [shell.blackAreaFillDraft]
  );
  const activeDumpIndex = getActiveDumpIndex(shell.blackAreaFillDraft);
  const multiContainment = useMemo(
    () => (blackFillActive
      ? validateDumpsInsideTarget(shell.blackAreaFillDraft.target, dumpDrafts)
      : null),
    [blackFillActive, dumpDrafts, shell.blackAreaFillDraft.target]
  );
  const activeDumpContainment = multiContainment?.dumpResults[activeDumpIndex];
  const activePinMode = blackFillActive ? shell.blackAreaFillMode : shell.pinOutlineMode;
  const activePinDraft = blackFillActive ? shell.blackAreaFillActiveZoneDraft : shell.pinOutlineDraft;
  const editingDumpZone = blackFillActive && shell.blackAreaFillDraft.activeZone === 'dump';
  const activePinTheme = blackFillActive
    ? (editingDumpZone ? 'blackDump' : 'blackTarget')
    : 'outline';
  const secondaryOverlay = useMemo(() => {
    if (!blackFillActive || !multiContainment) return null;
    if (editingDumpZone) {
      const otherDumps = dumpDrafts
        .map((d, i) => ({ d, i }))
        .filter(({ d, i }) => i !== activeDumpIndex && d.pins.length > 0)
        .map(({ d, i }) => ({
          draft: d,
          theme: 'blackDump' as const,
          outOfBoundsPinIds: multiContainment.dumpResults[i]?.outOfBoundsPinIds,
          outOfBoundsEdgePinIds: multiContainment.dumpResults[i]?.outOfBoundsEdgePinIds
        }));
      return {
        draft: shell.blackAreaFillDraft.target,
        theme: 'blackTarget' as const,
        extraOverlays: otherDumps
      };
    }
    const nonEmptyDumps = dumpDrafts
      .map((d, i) => ({ d, i }))
      .filter(({ d }) => d.pins.length > 0)
      .map(({ d, i }) => ({
        draft: d,
        theme: 'blackDump' as const,
        outOfBoundsPinIds: multiContainment.dumpResults[i]?.outOfBoundsPinIds,
        outOfBoundsEdgePinIds: multiContainment.dumpResults[i]?.outOfBoundsEdgePinIds
      }));
    if (nonEmptyDumps.length === 0) return null;
    const [first, ...rest] = nonEmptyDumps;
    return {
      ...first,
      extraOverlays: rest
    };
  }, [activeDumpIndex, blackFillActive, dumpDrafts, editingDumpZone, multiContainment, shell.blackAreaFillDraft.target]);
  const pinOutlineConstrainPolygon = editingDumpZone
    ? (multiContainment?.targetClosed ? multiContainment.targetPolygon : [])
    : null;
  const pinOutlineOutOfBoundsPinIds = editingDumpZone ? activeDumpContainment?.outOfBoundsPinIds : undefined;
  const pinOutlineOutOfBoundsEdgePinIds = editingDumpZone ? activeDumpContainment?.outOfBoundsEdgePinIds : undefined;
  const activePinChange = blackFillActive ? shell.updateBlackAreaFillActiveZoneDraft : shell.setPinOutlineDraft;

  const isSoloActive = layerView?.isSoloActive ?? false;
  const effectiveSoloLayerIds = layerView?.effectiveSoloLayerIds;
  const forcedVisibleSoloLayerIds = layerView?.forcedVisibleSoloLayerIds;
  const soloStageRole = useMemo(
    () => (isSoloActive && effectiveSoloLayerIds && forcedVisibleSoloLayerIds
      ? applySoloVisibilityToRole(editor.role, {
          isSoloActive,
          effectiveSoloLayerIds,
          forcedVisibleSoloLayerIds
        })
      : editor.role),
    [editor.role, effectiveSoloLayerIds, forcedVisibleSoloLayerIds, isSoloActive]
  );
  const stageRole = useMemo(() => {
    const preview = shell.blackAreaFillPreview;
    if (!preview || preview.decorations.length === 0) return soloStageRole;
    const settings=editor.insertDraftSettings;
    return replaceDecorationGroupBatchIntoRole(soloStageRole,preview.hideGroupId,preview.decorations,'',
      settingsForScope(settings,settings.scopes.mergeBatch))?.role ?? soloStageRole;
  }, [soloStageRole, editor.insertDraftSettings, shell.blackAreaFillPreview]);
  const stageOrder=useMemo(()=>stageRole===soloStageRole?reference.layerOrder:
    reconcileReferenceImageLayerOrder(reference.layerOrder,layerIdsForRole(stageRole).reverse(),
      new Set(reference.images.map(image=>image.id))),
    [stageRole,soloStageRole,reference.layerOrder,reference.images]);
  const lockedLayerIds = layerView?.effectiveLockedLayerIds;
  const lockedReferenceImageIds = layerView?.activeLockedReferenceImageIds;
  const selectedDecoOnlyIds = useMemo(
    () => editor.selectedDecorationIds.filter((id) => id !== HEAD_LAYER_ID),
    [editor.selectedDecorationIds]
  );
  const allSelectedRoleLocked = Boolean(
    lockedLayerIds?.size &&
    selectedDecoOnlyIds.length > 0 &&
    selectedDecoOnlyIds.every((id) => lockedLayerIds.has(id))
  );
  const selectedReferenceImageLocked = Boolean(
    reference.selectedImage && lockedReferenceImageIds?.has(reference.selectedImage.id)
  );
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
          stageDecoClickSelect={shell.stageDecoClickSelect}
          lockedLayerIds={lockedLayerIds}
          lockedReferenceImageIds={lockedReferenceImageIds}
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
        transformDisabled={selectedDecoOnlyIds.length === 0}
        selectionLocked={allSelectedRoleLocked}
        referenceImageLocked={selectedReferenceImageLocked}
        faceAlwaysEnabled
        bodyAnimationLabel={shell.bodyAnimationLabel}
        bodyAnimationPlaying={shell.bodyAnimationPlaying}
        playbackToolVisible={shell.playbackToolVisible}
        headGlowAlwaysOn={shell.headGlowAlwaysOn}
        stageDecoClickSelect={shell.stageDecoClickSelect}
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
        onOpenWeaponAnimation={handleOpenWeaponAnimation}
        onStartWeaponAnimation={handleStartWeaponAnimation}
        onStopWeaponAnimation={handleStopWeaponAnimation}
        onRestartWeaponAnimation={shell.restartBodyAnimation}
        onTogglePlaybackTool={shell.togglePlaybackToolVisible}
        onToggleHeadGlowAlwaysOn={shell.toggleHeadGlowAlwaysOn}
        onToggleStageDecoClickSelect={shell.toggleStageDecoClickSelect}
        onStageScaleChange={editor.setStageScale}
        onReferenceImageBeginTransform={reference.beginTransform}
        onReferenceImageCommitTransform={reference.commitTransform}
        onReferenceImageCancelTransform={reference.cancelTransform}
        onReferenceImageTransformChange={handleReferenceImageTransformChange}
      />
    </section>
  );
});
