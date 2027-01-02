import { type CSSProperties, memo, type MouseEvent as ReactMouseEvent } from 'react';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { optionById } from '../../data/options';
import { t, useLocale } from '../../i18n';
import type { RemotePeerPresence } from '../../types/collab';
import type { PartOption } from '../../types/role';
import { AssetPreview } from '../AssetPreview';
import { LayerViewActionButtons } from './LayerActionButtons';
import { LayerDragHandle, LayerPeerBadges, type RowDragKeyDown, type RowDragPointerDown, resolveLockTitle } from './LayerRowShared';
import type { LayerHeadRowModel, LayerItemRowModel } from './layerListModels';

interface LayerSelectableRowLayoutProps {
  extraClassName?: string;
  dataLayerId: string;
  rowTestId: string;
  dragTestId: string;
  peerTestId: string;
  soloTestId: string;
  lockTestId: string;
  visibilityTestId: string;
  deleteTestId: string;
  rowId: string;
  depth: number;
  index: number;
  grouped: boolean;
  selected: boolean;
  visible: boolean;
  option: PartOption | undefined;
  rowTitle?: string;
  dragTitle: string;
  visibilityTitle: string;
  lockTitle: string;
  deleteTitle: string;
  deleteDisabled: boolean;
  isDragging: boolean;
  isSoloed: boolean;
  isEffectiveSolo: boolean;
  isSoloDimmed: boolean;
  isLocked: boolean;
  isInheritedLock: boolean;
  remotePeers?: readonly RemotePeerPresence[];
  onDragPointerDown?: RowDragPointerDown;
  onDragKeyDown?: RowDragKeyDown;
  onSelect(additive: boolean): void;
  onToggleVisibility(): void;
  onToggleSolo?(): void;
  onToggleLock?(): void;
  onDelete?(): void;
}

function LayerSelectableRowLayout({
  extraClassName = '',
  dataLayerId,
  rowTestId,
  dragTestId,
  peerTestId,
  soloTestId,
  lockTestId,
  visibilityTestId,
  deleteTestId,
  rowId,
  depth,
  index,
  grouped,
  selected,
  visible,
  option,
  rowTitle,
  dragTitle,
  visibilityTitle,
  lockTitle,
  deleteTitle,
  deleteDisabled,
  isDragging,
  isSoloed,
  isEffectiveSolo,
  isSoloDimmed,
  isLocked,
  isInheritedLock,
  remotePeers,
  onDragPointerDown,
  onDragKeyDown,
  onSelect,
  onToggleVisibility,
  onToggleSolo,
  onToggleLock,
  onDelete
}: LayerSelectableRowLayoutProps) {
  const peerAccent = remotePeers?.[0]?.color;
  return (
    <div
      className={`layer-row ${extraClassName} ${grouped ? 'group-child' : ''} ${selected ? 'selected' : ''} ${isDragging ? 'dragging' : ''} ${!visible ? 'muted' : ''} ${isSoloDimmed ? 'solo-dimmed' : ''} ${isLocked ? 'locked' : ''}`}
      style={{ '--layer-depth': depth, ...(peerAccent ? { boxShadow: `inset 3px 0 0 ${peerAccent}` } : {}) } as CSSProperties}
      role="option"
      aria-selected={selected}
      tabIndex={0}
      onClick={(event: ReactMouseEvent<HTMLDivElement>) => onSelect(event.ctrlKey || event.metaKey)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(event.ctrlKey || event.metaKey);
        }
      }}
      data-layer-id={dataLayerId}
      data-testid={rowTestId}
      data-locked={isLocked ? 'true' : undefined}
      title={rowTitle}
    >
      <LayerDragHandle
        className="drag-handle"
        testId={dragTestId}
        rowId={rowId}
        disabled={isLocked}
        isDragging={isDragging}
        title={dragTitle}
        onDragPointerDown={onDragPointerDown}
        onDragKeyDown={onDragKeyDown}
      />
      <div className="layer-badge">{index + 1}</div>
      <div className="layer-thumb">
        <AssetPreview option={option} size={50} />
      </div>
      <LayerPeerBadges remotePeers={remotePeers} testId={peerTestId} />
      <div className="layer-row-actions">
        <LayerViewActionButtons
          soloTestId={soloTestId}
          lockTestId={lockTestId}
          visibilityTestId={visibilityTestId}
          visibilityTitle={visibilityTitle}
          isVisible={visible}
          isSoloed={isSoloed}
          isEffectiveSolo={isEffectiveSolo}
          isLocked={isLocked}
          isInheritedLock={isInheritedLock}
          lockTitle={lockTitle}
          onToggleSolo={onToggleSolo}
          onToggleLock={onToggleLock}
          onToggleVisibility={onToggleVisibility}
        />
        <button
          className="layer-delete"
          type="button"
          data-testid={deleteTestId}
          disabled={deleteDisabled}
          aria-label={deleteTitle}
          title={deleteTitle}
          onClick={
            onDelete
              ? (event: ReactMouseEvent<HTMLButtonElement>) => {
                  event.stopPropagation();
                  onDelete();
                }
              : undefined
          }
        >
          ×
        </button>
      </div>
    </div>
  );
}

export const LayerItemRow = memo(function LayerItemRow({
  row,
  isDragging = false,
  isSoloed = false,
  isEffectiveSolo = false,
  isSoloDimmed = false,
  isLocked = false,
  isInheritedLock = false,
  onDragPointerDown,
  onDragKeyDown,
  remotePeers,
  onSelect,
  onToggleVisibility,
  onToggleSolo,
  onToggleLock,
  onDelete
}: {
  row: LayerItemRowModel;
  isDragging?: boolean;
  isSoloed?: boolean;
  isEffectiveSolo?: boolean;
  isSoloDimmed?: boolean;
  isLocked?: boolean;
  isInheritedLock?: boolean;
  onDragPointerDown?: RowDragPointerDown;
  onDragKeyDown?: RowDragKeyDown;
  remotePeers?: readonly RemotePeerPresence[];
  onSelect(id: string, additive: boolean): void;
  onToggleVisibility(id: string): void;
  onToggleSolo?(id: string): void;
  onToggleLock?(id: string): void;
  onDelete(id: string): void;
}) {
  useLocale();
  const { deco } = row;
  const lockTitle = resolveLockTitle(isLocked, isInheritedLock);
  return (
    <LayerSelectableRowLayout
      dataLayerId={deco.id}
      rowTestId={`layer-row-${deco.id}`}
      dragTestId={`layer-drag-${deco.id}`}
      peerTestId={`layer-peer-badge-${deco.id}`}
      soloTestId={`layer-solo-${deco.id}`}
      lockTestId={`layer-lock-${deco.id}`}
      visibilityTestId={`layer-visibility-${deco.id}`}
      deleteTestId={`layer-delete-${deco.id}`}
      rowId={row.rowId}
      depth={row.depth}
      index={row.index}
      grouped={row.grouped}
      selected={row.selected}
      visible={deco.visible}
      option={optionById[deco.assetId]}
      dragTitle={isLocked ? lockTitle : t('layer.dragHandle')}
      visibilityTitle={deco.visible ? t('layer.hide') : t('layer.show')}
      lockTitle={lockTitle}
      deleteTitle={isLocked ? lockTitle : t('layer.delete')}
      deleteDisabled={isLocked}
      isDragging={isDragging}
      isSoloed={isSoloed}
      isEffectiveSolo={isEffectiveSolo}
      isSoloDimmed={isSoloDimmed}
      isLocked={isLocked}
      isInheritedLock={isInheritedLock}
      remotePeers={remotePeers}
      onDragPointerDown={onDragPointerDown}
      onDragKeyDown={onDragKeyDown}
      onSelect={additive => onSelect(deco.id, additive)}
      onToggleVisibility={() => onToggleVisibility(deco.id)}
      onToggleSolo={onToggleSolo ? () => onToggleSolo(deco.id) : undefined}
      onToggleLock={onToggleLock ? () => onToggleLock(deco.id) : undefined}
      onDelete={() => onDelete(deco.id)}
    />
  );
});

export const HeadRow = memo(function HeadRow({
  row,
  headVisible,
  headOptionId,
  isDragging = false,
  isSoloed = false,
  isEffectiveSolo = false,
  isSoloDimmed = false,
  isLocked = false,
  isInheritedLock = false,
  onDragPointerDown,
  onDragKeyDown,
  remotePeers,
  onSelect,
  onToggleVisibility,
  onToggleSolo,
  onToggleLock
}: {
  row: LayerHeadRowModel;
  headVisible: boolean;
  headOptionId: string;
  isDragging?: boolean;
  isSoloed?: boolean;
  isEffectiveSolo?: boolean;
  isSoloDimmed?: boolean;
  isLocked?: boolean;
  isInheritedLock?: boolean;
  onDragPointerDown?: RowDragPointerDown;
  onDragKeyDown?: RowDragKeyDown;
  remotePeers?: readonly RemotePeerPresence[];
  onSelect(id: string, additive: boolean): void;
  onToggleVisibility(id: string): void;
  onToggleSolo?(id: string): void;
  onToggleLock?(id: string): void;
}) {
  useLocale();
  const lockTitle = resolveLockTitle(isLocked, isInheritedLock);
  return (
    <LayerSelectableRowLayout
      extraClassName="head-layer"
      dataLayerId="head"
      rowTestId="layer-row-head"
      dragTestId="layer-drag-head"
      peerTestId="layer-peer-badge-head"
      soloTestId="layer-solo-head"
      lockTestId="layer-lock-head"
      visibilityTestId="layer-visibility-head"
      deleteTestId="layer-delete-head"
      rowId={row.rowId}
      depth={row.depth}
      index={row.index}
      grouped={row.grouped}
      selected={row.selected}
      visible={headVisible}
      option={optionById[headOptionId]}
      rowTitle={t('layer.headTitle')}
      dragTitle={isLocked ? lockTitle : t('layer.headDrag')}
      visibilityTitle={!headVisible ? t('layer.headShow') : t('layer.headHide')}
      lockTitle={lockTitle}
      deleteTitle={t('layer.headCantDelete')}
      deleteDisabled
      isDragging={isDragging}
      isSoloed={isSoloed}
      isEffectiveSolo={isEffectiveSolo}
      isSoloDimmed={isSoloDimmed}
      isLocked={isLocked}
      isInheritedLock={isInheritedLock}
      remotePeers={remotePeers}
      onDragPointerDown={onDragPointerDown}
      onDragKeyDown={onDragKeyDown}
      onSelect={additive => onSelect(HEAD_LAYER_ID, additive)}
      onToggleVisibility={() => onToggleVisibility(HEAD_LAYER_ID)}
      onToggleSolo={onToggleSolo ? () => onToggleSolo(HEAD_LAYER_ID) : undefined}
      onToggleLock={onToggleLock ? () => onToggleLock(HEAD_LAYER_ID) : undefined}
    />
  );
});
