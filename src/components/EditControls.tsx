import { memo } from 'react';
import { t, useLocale } from '../i18n';
import { EditToolbar } from './edit-controls/EditToolbar';
import { ReferenceImageControls } from './edit-controls/ReferenceImageControls';
import { TransformRangePanel } from './edit-controls/TransformRangePanel';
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
  playback,
  stageOptions,
  limits,
  transformHandlers,
  mirrorActions,
  referenceImageHandlers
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
        bodyAnimationLabel={playback.bodyAnimationLabel}
        bodyAnimationPlaying={playback.bodyAnimationPlaying}
        playbackToolVisible={playback.playbackToolVisible}
        headGlowAlwaysOn={stageOptions.headGlowAlwaysOn}
        stageDecoClickSelect={stageOptions.stageDecoClickSelect}
        facingQuarterTurns={stageOptions.facingQuarterTurns}
        stageScale={stageOptions.stageScale}
        stageMinScale={stageOptions.stageMinScale}
        stageMaxScale={stageOptions.stageMaxScale}
        onCancelSelection={transformHandlers.onCancelSelection}
        onFlip={mirrorActions.onFlip}
        onMirrorCopyHorizontal={mirrorActions.onMirrorCopyHorizontal}
        onMirrorCopyVertical={mirrorActions.onMirrorCopyVertical}
        onCenterMirrorCopyHorizontal={mirrorActions.onCenterMirrorCopyHorizontal}
        onCenterMirrorCopyVertical={mirrorActions.onCenterMirrorCopyVertical}
        onFaceRotate={stageOptions.onFaceRotate}
        onOpenWeaponAnimation={playback.onOpenWeaponAnimation}
        onStartWeaponAnimation={playback.onStartWeaponAnimation}
        onStopWeaponAnimation={playback.onStopWeaponAnimation}
        onRestartWeaponAnimation={playback.onRestartWeaponAnimation}
        onTogglePlaybackTool={playback.onTogglePlaybackTool}
        onToggleHeadGlowAlwaysOn={stageOptions.onToggleHeadGlowAlwaysOn}
        onToggleStageDecoClickSelect={stageOptions.onToggleStageDecoClickSelect}
        onStageScaleChange={stageOptions.onStageScaleChange}
      />

      {referenceImage ? (
        <ReferenceImageControls
          image={referenceImage}
          positionRange={limits.positionRange}
          disabled={referenceImageLocked}
          onBegin={referenceImageHandlers?.onBeginTransform ?? NOOP}
          onCommit={referenceImageHandlers?.onCommitTransform ?? NOOP}
          onCancel={referenceImageHandlers?.onCancelTransform}
          onChange={referenceImageHandlers?.onTransformChange ?? NOOP}
        />
      ) : (
        <TransformRangePanel
          disabled={transformDisabled}
          editValues={editValues}
          positionRange={limits.positionRange}
          selectionScaleMin={limits.selectionScaleMin}
          selectionScaleMax={limits.selectionScaleMax}
          selectionRatioMin={limits.selectionRatioMin}
          selectionRatioMax={limits.selectionRatioMax}
          onBeginTransient={transformHandlers.onBeginTransient}
          onCommitTransient={transformHandlers.onCommitTransient}
          onCancelTransient={transformHandlers.onCancelTransient}
          onTransformChange={transformHandlers.onTransformChange}
        />
      )}
    </section>
  );
});
