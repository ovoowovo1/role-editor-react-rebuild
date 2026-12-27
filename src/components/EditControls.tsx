import { memo } from 'react';
import { t, useLocale } from '../i18n';
import { EditToolbar } from './edit-controls/EditToolbar';
import { TransformRangePanel } from './edit-controls/TransformRangePanel';
import { ReferenceImageControls } from './edit-controls/ReferenceImageControls';
import type { EditControlsProps } from './edit-controls/types';

const NOOP = () => undefined;

export const EditControls = memo(function EditControls({
  disabled,
  transformDisabled: transformDisabledProp = false,
  selectionLocked = false,
  referenceImageLocked = false,
  faceAlwaysEnabled = false,
  editValues,
  referenceImage = null,
  bodyAnimationLabel,
  bodyAnimationPlaying,
  playbackToolVisible,
  headGlowAlwaysOn,
  stageDecoClickSelect,
  facingQuarterTurns,
  stageScale,
  positionRange,
  stageMinScale,
  stageMaxScale,
  selectionScaleMin,
  selectionScaleMax,
  selectionRatioMin,
  selectionRatioMax,
  onBeginTransient,
  onCommitTransient,
  onCancelTransient,
  onCancelSelection,
  onTransformChange,
  onFlip,
  onMirrorCopyHorizontal,
  onMirrorCopyVertical,
  onCenterMirrorCopyHorizontal,
  onCenterMirrorCopyVertical,
  onFaceRotate,
  onOpenWeaponAnimation,
  onStartWeaponAnimation,
  onStopWeaponAnimation,
  onRestartWeaponAnimation,
  onTogglePlaybackTool,
  onToggleHeadGlowAlwaysOn,
  onToggleStageDecoClickSelect,
  onStageScaleChange,
  onReferenceImageBeginTransform,
  onReferenceImageCommitTransform,
  onReferenceImageCancelTransform,
  onReferenceImageTransformChange
}: EditControlsProps) {
  useLocale();
  const imageSelected = Boolean(referenceImage);
  const transformDisabled = disabled || transformDisabledProp || selectionLocked;
  const roleDisabled = transformDisabled || imageSelected;
  const faceDisabled = faceAlwaysEnabled ? false : roleDisabled;

  return (
    <section className={`edit-function ${roleDisabled ? 'disabled' : ''}`} aria-label={t('edit.controls')}>
      <EditToolbar
        disabled={roleDisabled}
        selectionDisabled={disabled && !imageSelected}
        faceDisabled={faceDisabled}
        bodyAnimationLabel={bodyAnimationLabel}
        bodyAnimationPlaying={bodyAnimationPlaying}
        playbackToolVisible={playbackToolVisible}
        headGlowAlwaysOn={headGlowAlwaysOn}
        stageDecoClickSelect={stageDecoClickSelect}
        facingQuarterTurns={facingQuarterTurns}
        stageScale={stageScale}
        stageMinScale={stageMinScale}
        stageMaxScale={stageMaxScale}
        onCancelSelection={onCancelSelection}
        onFlip={onFlip}
        onMirrorCopyHorizontal={onMirrorCopyHorizontal}
        onMirrorCopyVertical={onMirrorCopyVertical}
        onCenterMirrorCopyHorizontal={onCenterMirrorCopyHorizontal}
        onCenterMirrorCopyVertical={onCenterMirrorCopyVertical}
        onFaceRotate={onFaceRotate}
        onOpenWeaponAnimation={onOpenWeaponAnimation}
        onStartWeaponAnimation={onStartWeaponAnimation}
        onStopWeaponAnimation={onStopWeaponAnimation}
        onRestartWeaponAnimation={onRestartWeaponAnimation}
        onTogglePlaybackTool={onTogglePlaybackTool}
        onToggleHeadGlowAlwaysOn={onToggleHeadGlowAlwaysOn}
        onToggleStageDecoClickSelect={onToggleStageDecoClickSelect}
        onStageScaleChange={onStageScaleChange}
      />

      {referenceImage ? (
        <ReferenceImageControls
          image={referenceImage}
          positionRange={positionRange}
          disabled={referenceImageLocked}
          onBegin={onReferenceImageBeginTransform ?? NOOP}
          onCommit={onReferenceImageCommitTransform ?? NOOP}
          onCancel={onReferenceImageCancelTransform}
          onChange={onReferenceImageTransformChange ?? NOOP}
        />
      ) : (
        <TransformRangePanel
          disabled={transformDisabled}
          editValues={editValues}
          positionRange={positionRange}
          selectionScaleMin={selectionScaleMin}
          selectionScaleMax={selectionScaleMax}
          selectionRatioMin={selectionRatioMin}
          selectionRatioMax={selectionRatioMax}
          onBeginTransient={onBeginTransient}
          onCommitTransient={onCommitTransient}
          onCancelTransient={onCancelTransient}
          onTransformChange={onTransformChange}
        />
      )}
    </section>
  );
});
