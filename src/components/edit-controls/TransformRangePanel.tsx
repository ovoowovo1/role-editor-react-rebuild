import { memo } from 'react';
import { useStableController } from '../../hooks/useStableController';
import { t, useLocale } from '../../i18n';
import type { TransformValues } from '../../types/role';
import { RangeControl } from './RangeControl';

interface TransformRangePanelProps {
  disabled: boolean;
  editValues: TransformValues;
  positionRange: number;
  selectionScaleMin: number;
  selectionScaleMax: number;
  selectionRatioMin: number;
  selectionRatioMax: number;
  onBeginTransient(preview?: boolean): void;
  onCommitTransient(): void;
  onCancelTransient?(): void;
  onTransformChange(patch: Partial<TransformValues>, commit?: boolean): void;
}

export const TransformRangePanel = memo(function TransformRangePanel({
  disabled,
  editValues,
  positionRange,
  selectionScaleMin,
  selectionScaleMax,
  selectionRatioMin,
  selectionRatioMax,
  onBeginTransient,
  onCommitTransient,
  onCancelTransient,
  onTransformChange
}: TransformRangePanelProps) {
  useLocale();
  const pr = Math.max(1, positionRange);
  const preview = Boolean(onCancelTransient);
  const handlers = useStableController({ onBeginTransient, onTransformChange, preview }, get => ({
    handleBegin: () => get().onBeginTransient(get().preview),
    onRotateChange: (rotate: number, commit?: boolean) => get().onTransformChange({ rotate }, commit),
    onScaleChange: (scale: number, commit?: boolean) => get().onTransformChange({ scale }, commit),
    onRatioChange: (ratio: number, commit?: boolean) => get().onTransformChange({ ratio }, commit),
    onPosXChange: (posX: number, commit?: boolean) => get().onTransformChange({ posX }, commit),
    onPosYChange: (posY: number, commit?: boolean) => get().onTransformChange({ posY }, commit)
  }));

  return (
    <div className="range-root">
      <RangeControl
        label={t('edit.rotate')}
        testId="transform-rotate"
        value={editValues.rotate}
        min={-180}
        max={180}
        step={0.25}
        disabled={disabled}
        onBegin={handlers.handleBegin}
        onCommit={onCommitTransient}
        onCancel={onCancelTransient}
        onChange={handlers.onRotateChange}
      />
      <RangeControl
        label={t('edit.scale')}
        testId="transform-scale"
        value={editValues.scale}
        min={selectionScaleMin}
        max={selectionScaleMax}
        step={0.001}
        disabled={disabled}
        onBegin={handlers.handleBegin}
        onCommit={onCommitTransient}
        onCancel={onCancelTransient}
        onChange={handlers.onScaleChange}
      />
      <RangeControl
        label={t('edit.ratio')}
        testId="transform-ratio"
        value={editValues.ratio}
        min={selectionRatioMin}
        max={selectionRatioMax}
        step={0.001}
        disabled={disabled}
        onBegin={handlers.handleBegin}
        onCommit={onCommitTransient}
        onCancel={onCancelTransient}
        onChange={handlers.onRatioChange}
      />
      <div className="position-row">
        <RangeControl
          label={t('edit.posX')}
          testId="transform-pos-x"
          value={editValues.posX}
          min={-pr}
          max={pr}
          step={0.1}
          disabled={disabled}
          onBegin={handlers.handleBegin}
          onCommit={onCommitTransient}
          onCancel={onCancelTransient}
          numberMin={null}
          numberMax={null}
          onChange={handlers.onPosXChange}
        />
        <RangeControl
          label={t('edit.posY')}
          testId="transform-pos-y"
          value={editValues.posY}
          min={-pr}
          max={pr}
          step={0.1}
          disabled={disabled}
          onBegin={handlers.handleBegin}
          onCommit={onCommitTransient}
          onCancel={onCancelTransient}
          numberMin={null}
          numberMax={null}
          onChange={handlers.onPosYChange}
        />
      </div>
    </div>
  );
});
