import { memo } from 'react';
import { useStableController } from '../../hooks/useStableController';
import { t, useLocale } from '../../i18n';
import type { ReferenceImageLayer } from '../../types/referenceImage';
import { RangeControl } from './RangeControl';

interface ReferenceImageControlsProps {
  image: ReferenceImageLayer;
  positionRange: number;
  disabled?: boolean;
  onBegin(): void;
  onCommit(): void;
  onCancel?(): void;
  onChange(patch: { x?: number; y?: number; scale?: number; opacity?: number }, commit?: boolean): void;
}

export const ReferenceImageControls = memo(function ReferenceImageControls({
  image,
  positionRange,
  disabled = false,
  onBegin,
  onCommit,
  onCancel,
  onChange
}: ReferenceImageControlsProps) {
  useLocale();
  const range = Math.max(1, positionRange);
  const handlers = useStableController({ onChange }, get => ({
    onOpacityChange: (opacity: number, commit?: boolean) => get().onChange({ opacity }, commit),
    onScaleChange: (scale: number, commit?: boolean) => get().onChange({ scale }, commit),
    onPosXChange: (x: number, commit?: boolean) => get().onChange({ x }, commit),
    onPosYChange: (y: number, commit?: boolean) => get().onChange({ y }, commit)
  }));
  return (
    <div className={`range-root reference-image-controls ${disabled ? 'disabled' : ''}`}>
      <RangeControl
        label={t('referenceImage.opacity')}
        testId="reference-image-opacity"
        value={image.opacity}
        min={0}
        max={1}
        step={0.01}
        disabled={disabled}
        onBegin={onBegin}
        onCommit={onCommit}
        onCancel={onCancel}
        onChange={handlers.onOpacityChange}
      />
      <RangeControl
        label={t('referenceImage.scale')}
        testId="reference-image-scale"
        value={image.scale}
        min={0.05}
        max={8}
        step={0.01}
        disabled={disabled}
        onBegin={onBegin}
        onCommit={onCommit}
        onCancel={onCancel}
        onChange={handlers.onScaleChange}
      />
      <div className="position-row">
        <RangeControl
          label={t('referenceImage.posX')}
          testId="reference-image-pos-x"
          value={image.x}
          min={-range}
          max={range}
          step={0.1}
          disabled={disabled}
          numberMin={null}
          numberMax={null}
          onBegin={onBegin}
          onCommit={onCommit}
          onCancel={onCancel}
          onChange={handlers.onPosXChange}
        />
        <RangeControl
          label={t('referenceImage.posY')}
          testId="reference-image-pos-y"
          value={image.y}
          min={-range}
          max={range}
          step={0.1}
          disabled={disabled}
          numberMin={null}
          numberMax={null}
          onBegin={onBegin}
          onCommit={onCommit}
          onCancel={onCancel}
          onChange={handlers.onPosYChange}
        />
      </div>
    </div>
  );
});
