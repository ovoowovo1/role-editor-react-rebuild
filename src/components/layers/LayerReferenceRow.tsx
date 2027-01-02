import { memo } from 'react';
import { t, useLocale } from '../../i18n';
import { LayerViewActionButtons } from './LayerActionButtons';
import { LayerDragHandle, type RowDragKeyDown, type RowDragPointerDown } from './LayerRowShared';
import type { LayerReferenceImageRowModel } from './layerListModels';

export const ReferenceImageRow = memo(function ReferenceImageRow({
  row,
  isDragging = false,
  isLocked = false,
  onDragPointerDown,
  onDragKeyDown,
  onSelect,
  onToggleVisibility,
  onToggleLock,
  onDelete
}: {
  row: LayerReferenceImageRowModel;
  isDragging?: boolean;
  isLocked?: boolean;
  onDragPointerDown?: RowDragPointerDown;
  onDragKeyDown?: RowDragKeyDown;
  onSelect(id: string): void;
  onToggleVisibility(id: string): void;
  onToggleLock?(id: string): void;
  onDelete(id: string): void;
}) {
  useLocale();
  const image = row.referenceImage;
  const lockTitle = isLocked ? t('layer.unlock') : t('layer.lock');
  const dragTitle = isLocked ? lockTitle : t('layer.dragHandle');
  return (
    <div
      className={`layer-row reference-image-row ${row.selected ? 'selected' : ''} ${isDragging ? 'dragging' : ''} ${!image.visible ? 'muted' : ''} ${isLocked ? 'locked' : ''}`}
      role="option"
      aria-selected={row.selected}
      tabIndex={0}
      data-layer-id={row.rowId}
      data-reference-image-id={image.id}
      data-testid={`reference-image-row-${image.id}`}
      data-locked={isLocked ? 'true' : undefined}
      onClick={() => onSelect(image.id)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(image.id);
        }
      }}
    >
      <LayerDragHandle
        className="drag-handle"
        testId={`reference-image-drag-${image.id}`}
        rowId={row.rowId}
        disabled={isLocked}
        isDragging={isDragging}
        title={dragTitle}
        onDragPointerDown={onDragPointerDown}
        onDragKeyDown={onDragKeyDown}
      />
      <div className="layer-thumb">
        <img src={image.src} alt="" width={50} height={50} />
      </div>
      <div className="layer-meta">
        <strong title={image.name}>{image.name}</strong>
      </div>
      <div className="layer-row-actions">
        <LayerViewActionButtons
          lockTestId={`reference-image-lock-${image.id}`}
          visibilityTestId={`reference-image-visibility-${image.id}`}
          visibilityTitle={image.visible ? t('layer.hide') : t('layer.show')}
          isVisible={image.visible}
          isLocked={isLocked}
          lockTitle={lockTitle}
          onToggleLock={onToggleLock ? () => onToggleLock(image.id) : undefined}
          onToggleVisibility={() => onToggleVisibility(image.id)}
        />
        <button
          className="layer-delete"
          type="button"
          data-testid={`reference-image-delete-${image.id}`}
          disabled={isLocked}
          aria-label={isLocked ? lockTitle : t('layer.delete')}
          title={isLocked ? lockTitle : t('layer.delete')}
          onClick={event => {
            event.stopPropagation();
            onDelete(image.id);
          }}
        >
          ×
        </button>
      </div>
    </div>
  );
});
