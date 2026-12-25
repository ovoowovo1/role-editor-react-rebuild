import {
  memo,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent
} from 'react';
import { t, useLocale } from '../../i18n';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { optionById } from '../../mock/options';
import type { RemotePeerPresence } from '../../types/collab';
import type { HeadLayerTransform } from '../../types/role';
import { AssetPreview } from '../AssetPreview';
import { LayerViewActionButtons } from './LayerActionButtons';
import type { LayerRowModel } from './layerListModels';

type RowDragPointerDown = (rowId: string, event: ReactPointerEvent<HTMLButtonElement>) => void;
type RowDragKeyDown = (rowId: string, event: ReactKeyboardEvent<HTMLButtonElement>) => void;

function peerInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : '?';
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
  row: LayerRowModel;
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
  const deco = row.deco!;
  const option = optionById[deco.assetId];
  const peerAccent = remotePeers?.[0]?.color;
  const lockTitle = isInheritedLock
    ? t('layer.lockedByGroup')
    : isLocked
      ? t('layer.unlock')
      : t('layer.lock');
  const dragTitle = isLocked ? lockTitle : t('layer.dragHandle');

  return (
    <div
      className={`layer-row ${row.grouped ? 'group-child' : ''} ${row.selected ? 'selected' : ''} ${isDragging ? 'dragging' : ''} ${!deco.visible ? 'muted' : ''} ${isSoloDimmed ? 'solo-dimmed' : ''} ${isLocked ? 'locked' : ''}`}
      style={{ '--layer-depth': row.depth, ...(peerAccent ? { boxShadow: `inset 3px 0 0 ${peerAccent}` } : {}) } as CSSProperties}
      onClick={(event: ReactMouseEvent<HTMLDivElement>) => onSelect(deco.id, event.ctrlKey || event.metaKey)}
      data-layer-id={deco.id}
      data-testid={`layer-row-${deco.id}`}
      data-locked={isLocked ? 'true' : undefined}
    >
      <button
        className="drag-handle"
        type="button"
        data-testid={`layer-drag-${deco.id}`}
        aria-pressed={!isLocked && isDragging}
        disabled={isLocked}
        tabIndex={isLocked ? -1 : 0}
        aria-label={dragTitle}
        title={dragTitle}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={isLocked ? undefined : (event) => onDragPointerDown?.(row.rowId, event)}
        onKeyDown={isLocked ? undefined : (event) => onDragKeyDown?.(row.rowId, event)}
      >
        <span aria-hidden="true">⋮⋮</span>
      </button>
      <div className="layer-badge">{(row.index ?? 0) + 1}</div>
      <div className="layer-thumb">
        <AssetPreview option={option} size={50} />
      </div>
      {remotePeers?.length ? (
        <div className="layer-peer-badges" data-testid={`layer-peer-badge-${deco.id}`}>
          {remotePeers.slice(0, 3).map((peer) => (
            <span
              key={peer.clientId}
              className="layer-peer-dot"
              style={{ backgroundColor: peer.color }}
              title={peer.name}
            >
              {peerInitial(peer.name)}
            </span>
          ))}
        </div>
      ) : null}
      <div className="layer-row-actions">
        <LayerViewActionButtons
          soloTestId={`layer-solo-${deco.id}`}
          lockTestId={`layer-lock-${deco.id}`}
          visibilityTestId={`layer-visibility-${deco.id}`}
          visibilityTitle={deco.visible ? t('layer.hide') : t('layer.show')}
          isVisible={deco.visible}
          isSoloed={isSoloed}
          isEffectiveSolo={isEffectiveSolo}
          isLocked={isLocked}
          isInheritedLock={isInheritedLock}
          lockTitle={lockTitle}
          onToggleSolo={onToggleSolo ? () => onToggleSolo(deco.id) : undefined}
          onToggleLock={onToggleLock ? () => onToggleLock(deco.id) : undefined}
          onToggleVisibility={() => onToggleVisibility(deco.id)}
        />
        <button
          className="layer-delete"
          type="button"
          data-testid={`layer-delete-${deco.id}`}
          disabled={isLocked}
          aria-label={isLocked ? lockTitle : t('layer.delete')}
          title={isLocked ? lockTitle : t('layer.delete')}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onDelete(deco.id);
          }}
        >
          ×
        </button>
      </div>
    </div>
  );
});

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
  row: LayerRowModel;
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
  const image = row.referenceImage!;
  const lockTitle = isLocked ? t('layer.unlock') : t('layer.lock');
  const dragTitle = isLocked ? lockTitle : t('layer.dragHandle');
  return (
    <div
      className={`layer-row reference-image-row ${row.selected ? 'selected' : ''} ${isDragging ? 'dragging' : ''} ${!image.visible ? 'muted' : ''} ${isLocked ? 'locked' : ''}`}
      data-layer-id={row.rowId}
      data-reference-image-id={image.id}
      data-testid={`reference-image-row-${image.id}`}
      data-locked={isLocked ? 'true' : undefined}
      onClick={() => onSelect(image.id)}
    >
      <button
        className="drag-handle"
        type="button"
        data-testid={`reference-image-drag-${image.id}`}
        aria-pressed={!isLocked && isDragging}
        disabled={isLocked}
        tabIndex={isLocked ? -1 : 0}
        aria-label={dragTitle}
        title={dragTitle}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={isLocked ? undefined : (event) => onDragPointerDown?.(row.rowId, event)}
        onKeyDown={isLocked ? undefined : (event) => onDragKeyDown?.(row.rowId, event)}
      >
        <span aria-hidden="true">⋮⋮</span>
      </button>
      <div className="layer-thumb"><img src={image.src} alt="" width={50} height={50} /></div>
      <div className="layer-meta"><strong title={image.name}>{image.name}</strong></div>
      <div className="layer-row-actions">
        <button
          className={`layer-icon-button layer-lock-button ${isLocked ? 'active' : ''}`}
          type="button"
          data-testid={`reference-image-lock-${image.id}`}
          aria-pressed={isLocked}
          aria-label={lockTitle}
          title={lockTitle}
          onClick={(event) => { event.stopPropagation(); onToggleLock?.(image.id); }}
        >
          <span className="material-icons" aria-hidden="true">
            {isLocked ? 'lock' : 'lock_open'}
          </span>
        </button>
        <button
          className="layer-icon-button"
          type="button"
          data-testid={`reference-image-visibility-${image.id}`}
          aria-pressed={!image.visible}
          aria-label={image.visible ? t('layer.hide') : t('layer.show')}
          title={image.visible ? t('layer.hide') : t('layer.show')}
          onClick={(event) => { event.stopPropagation(); onToggleVisibility(image.id); }}
        >
          {image.visible ? '◉' : '○'}
        </button>
        <button
          className="layer-delete"
          type="button"
          data-testid={`reference-image-delete-${image.id}`}
          disabled={isLocked}
          aria-label={isLocked ? lockTitle : t('layer.delete')}
          title={isLocked ? lockTitle : t('layer.delete')}
          onClick={(event) => { event.stopPropagation(); onDelete(image.id); }}
        >×</button>
      </div>
    </div>
  );
});

export const HeadRow = memo(function HeadRow({
  row,
  headLayer,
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
  row: LayerRowModel;
  headLayer: HeadLayerTransform;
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
  const option = optionById[headOptionId];
  const peerAccent = remotePeers?.[0]?.color;
  const lockTitle = isInheritedLock
    ? t('layer.lockedByGroup')
    : isLocked
      ? t('layer.unlock')
      : t('layer.lock');
  const dragTitle = isLocked ? lockTitle : t('layer.headDrag');

  return (
    <div
      className={`layer-row head-layer ${row.grouped ? 'group-child' : ''} ${row.selected ? 'selected' : ''} ${isDragging ? 'dragging' : ''} ${headLayer.visible === false ? 'muted' : ''} ${isSoloDimmed ? 'solo-dimmed' : ''} ${isLocked ? 'locked' : ''}`}
      style={{ '--layer-depth': row.depth, ...(peerAccent ? { boxShadow: `inset 3px 0 0 ${peerAccent}` } : {}) } as CSSProperties}
      data-layer-id="head"
      data-testid="layer-row-head"
      data-locked={isLocked ? 'true' : undefined}
      title={t('layer.headTitle')}
      onClick={(event: ReactMouseEvent<HTMLDivElement>) => onSelect(HEAD_LAYER_ID, event.ctrlKey || event.metaKey)}
    >
      <button
        className="drag-handle"
        type="button"
        data-testid="layer-drag-head"
        aria-pressed={!isLocked && isDragging}
        disabled={isLocked}
        tabIndex={isLocked ? -1 : 0}
        aria-label={dragTitle}
        title={dragTitle}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={isLocked ? undefined : (event) => onDragPointerDown?.(row.rowId, event)}
        onKeyDown={isLocked ? undefined : (event) => onDragKeyDown?.(row.rowId, event)}
      >
        <span aria-hidden="true">⋮⋮</span>
      </button>
      <div className="layer-badge">{(row.index ?? 0) + 1}</div>
      <div className="layer-thumb">
        <AssetPreview option={option} size={50} />
      </div>
      {remotePeers?.length ? (
        <div className="layer-peer-badges" data-testid="layer-peer-badge-head">
          {remotePeers.slice(0, 3).map((peer) => (
            <span
              key={peer.clientId}
              className="layer-peer-dot"
              style={{ backgroundColor: peer.color }}
              title={peer.name}
            >
              {peerInitial(peer.name)}
            </span>
          ))}
        </div>
      ) : null}
      <div className="layer-row-actions">
        <LayerViewActionButtons
          soloTestId="layer-solo-head"
          lockTestId="layer-lock-head"
          visibilityTestId="layer-visibility-head"
          visibilityTitle={headLayer.visible === false ? t('layer.headShow') : t('layer.headHide')}
          isVisible={headLayer.visible !== false}
          isSoloed={isSoloed}
          isEffectiveSolo={isEffectiveSolo}
          isLocked={isLocked}
          isInheritedLock={isInheritedLock}
          lockTitle={lockTitle}
          onToggleSolo={onToggleSolo ? () => onToggleSolo(HEAD_LAYER_ID) : undefined}
          onToggleLock={onToggleLock ? () => onToggleLock(HEAD_LAYER_ID) : undefined}
          onToggleVisibility={() => onToggleVisibility(HEAD_LAYER_ID)}
        />
        <button className="layer-delete" type="button" data-testid="layer-delete-head" disabled aria-label={t('layer.headCantDelete')} title={t('layer.headCantDelete')}>
          ×
        </button>
      </div>
    </div>
  );
});

export const GroupHeaderRow = memo(function GroupHeaderRow({
  row,
  isDragging = false,
  isJoinTarget = false,
  isSoloed = false,
  isEffectiveSolo = false,
  isSoloDimmed = false,
  isLocked = false,
  isInheritedLock = false,
  hasLockedDescendant = false,
  onDragPointerDown,
  onDragKeyDown,
  onSelectGroup,
  onToggleGroupCollapsed,
  onToggleGroupVisibility,
  onToggleGroupSolo,
  onToggleGroupLock,
  onRenameGroup,
  onUngroup
}: {
  row: LayerRowModel;
  isDragging?: boolean;
  isJoinTarget?: boolean;
  isSoloed?: boolean;
  isEffectiveSolo?: boolean;
  isSoloDimmed?: boolean;
  isLocked?: boolean;
  isInheritedLock?: boolean;
  hasLockedDescendant?: boolean;
  onDragPointerDown?: RowDragPointerDown;
  onDragKeyDown?: RowDragKeyDown;
  onSelectGroup(groupId: string, additive: boolean): void;
  onToggleGroupCollapsed(groupId: string): void;
  onToggleGroupVisibility(groupId: string): void;
  onToggleGroupSolo?(groupId: string): void;
  onToggleGroupLock?(groupId: string): void;
  onRenameGroup(groupId: string, name: string): void;
  onUngroup(groupId: string): void;
}) {
  useLocale();
  const group = row.group!;
  const isStructureLocked = isLocked || hasLockedDescendant;
  const lockTitle = isInheritedLock
    ? t('layer.lockedByGroup')
    : isLocked
      ? t('layer.unlock')
      : t('layer.lock');
  const structureLockTitle = isLocked ? lockTitle : t('layer.lockedByGroup');
  const dragTitle = isStructureLocked ? structureLockTitle : t('layer.groupDrag');
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(group.name);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!editing) setDraftName(group.name);
  }, [editing, group.name]);

  useEffect(() => {
    if (!editing) return;
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [editing]);

  useEffect(() => {
    if (isLocked && editing) {
      setDraftName(group.name);
      setEditing(false);
    }
  }, [editing, group.name, isLocked]);

  const startEditing = () => {
    if (isLocked) return;
    setDraftName(group.name);
    setEditing(true);
  };

  const commitEditing = () => {
    const trimmed = draftName.trim();
    setEditing(false);
    if (trimmed && trimmed !== group.name) onRenameGroup(group.id, trimmed);
    else setDraftName(group.name);
  };

  const cancelEditing = () => {
    setDraftName(group.name);
    setEditing(false);
  };

  const handleEditKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') commitEditing();
    if (event.key === 'Escape') cancelEditing();
  };

  return (
    <div
      className={`layer-group ${row.selected ? 'selected' : ''} ${isDragging ? 'dragging' : ''} ${isJoinTarget ? 'join-target' : ''} ${group.visible === false ? 'muted' : ''} ${isSoloDimmed ? 'solo-dimmed' : ''} ${isLocked ? 'locked' : ''}`}
      style={{ '--layer-depth': row.depth } as CSSProperties}
      onClick={(event: ReactMouseEvent<HTMLDivElement>) => onSelectGroup(group.id, event.ctrlKey || event.metaKey)}
      data-group-id={group.id}
      data-testid={`group-row-${group.id}`}
      data-depth={Math.min(row.depth, 4)}
      data-locked={isLocked ? 'true' : undefined}
    >
      <button
        className="group-drag-handle"
        type="button"
        data-testid={`group-drag-${group.id}`}
        aria-pressed={!isStructureLocked && isDragging}
        disabled={isStructureLocked}
        tabIndex={isStructureLocked ? -1 : 0}
        aria-label={dragTitle}
        title={dragTitle}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={isStructureLocked ? undefined : (event) => onDragPointerDown?.(row.rowId, event)}
        onKeyDown={isStructureLocked ? undefined : (event) => onDragKeyDown?.(row.rowId, event)}
      >
        <span aria-hidden="true">⋮⋮</span>
      </button>
      <button
        className="group-toggle"
        type="button"
        data-testid={`group-toggle-${group.id}`}
        aria-expanded={!row.collapsed}
        aria-label={row.collapsed ? t('layer.groupExpand') : t('layer.groupCollapse')}
        title={row.collapsed ? t('layer.groupExpand') : t('layer.groupCollapse')}
        onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
          event.stopPropagation();
          onToggleGroupCollapsed(group.id);
        }}
      >
        {row.collapsed ? '▸' : '▾'}
      </button>
      <div className="group-meta">
        {editing ? (
          <input
            ref={inputRef}
            className="group-name-input"
            data-testid={`group-name-input-${group.id}`}
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={handleEditKeyDown}
            onBlur={commitEditing}
            aria-label={t('layer.groupName')}
          />
        ) : (
          <strong onDoubleClick={(event) => {
            event.stopPropagation();
            startEditing();
          }}>
            {group.name}
          </strong>
        )}
        <span>{t('layer.groupLayers', { count: row.itemCount ?? 0, plural: (row.itemCount ?? 0) === 1 ? '' : 's' })}</span>
      </div>
      <div className="group-row-actions">
        <button
          className="layer-icon-button group-edit"
          type="button"
          data-testid={`group-edit-${group.id}`}
          disabled={isLocked}
          aria-label={isLocked ? lockTitle : t('layer.rename')}
          title={isLocked ? lockTitle : t('layer.rename')}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            startEditing();
          }}
        >
          <span className="material-icons" aria-hidden="true">
            edit
          </span>
        </button>
        <LayerViewActionButtons
          soloTestId={`group-solo-${group.id}`}
          lockTestId={`group-lock-${group.id}`}
          visibilityTestId={`group-visibility-${group.id}`}
          visibilityTitle={group.visible === false ? t('layer.groupShow') : t('layer.groupHide')}
          isVisible={group.visible !== false}
          isSoloed={isSoloed}
          isEffectiveSolo={isEffectiveSolo}
          isLocked={isLocked}
          isInheritedLock={isInheritedLock}
          lockTitle={lockTitle}
          onToggleSolo={onToggleGroupSolo ? () => onToggleGroupSolo(group.id) : undefined}
          onToggleLock={onToggleGroupLock ? () => onToggleGroupLock(group.id) : undefined}
          onToggleVisibility={() => onToggleGroupVisibility(group.id)}
        />
        <button
          className="layer-icon-button group-ungroup"
          type="button"
          data-testid={`group-ungroup-${group.id}`}
          disabled={isStructureLocked}
          aria-label={isStructureLocked ? structureLockTitle : t('layer.ungroup')}
          title={isStructureLocked ? structureLockTitle : t('layer.ungroup')}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onUngroup(group.id);
          }}
        >
          <span className="material-icons" aria-hidden="true">
            link_off
          </span>
        </button>
      </div>
    </div>
  );
});
