import { memo, useCallback } from 'react';
import { t } from '../../i18n';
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
  const range = Math.max(1, positionRange);
  const handleOpacityChange = useCallback((opacity: number, commit?: boolean) => onChange({ opacity }, commit), [onChange]);
  const handleScaleChange = useCallback((scale: number, commit?: boolean) => onChange({ scale }, commit), [onChange]);
  const handlePosXChange = useCallback((x: number, commit?: boolean) => onChange({ x }, commit), [onChange]);
  const handlePosYChange = useCallback((y: number, commit?: boolean) => onChange({ y }, commit), [onChange]);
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
        onChange={handleOpacityChange}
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
        onChange={handleScaleChange}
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
          onChange={handlePosXChange}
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
          onChange={handlePosYChange}
        />
      </div>
    </div>
  );
});
