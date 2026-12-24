import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent
} from 'react';
import { t } from '../../i18n';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { optionById } from '../../mock/options';
import type { RemotePeerPresence } from '../../types/collab';
import type { HeadLayerTransform } from '../../types/role';
import { AssetPreview } from '../AssetPreview';
import type { LayerRowModel } from './layerListModels';

type DragHandleProps = Pick<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'aria-pressed' | 'disabled' | 'onClick' | 'onKeyDown' | 'onPointerDown' | 'tabIndex'
>;

export function LayerItemRow({
  row,
  isDragging = false,
  isSoloed = false,
  isEffectiveSolo = false,
  isSoloDimmed = false,
  isLocked = false,
  isInheritedLock = false,
  dragHandleProps,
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
  dragHandleProps?: DragHandleProps;
  remotePeers?: readonly RemotePeerPresence[];
  onSelect(id: string, additive: boolean): void;
  onToggleVisibility(id: string): void;
  onToggleSolo?(id: string): void;
  onToggleLock?(id: string): void;
  onDelete(id: string): void;
}) {
  const deco = row.deco!;
  const option = optionById[deco.assetId];
  const peerAccent = remotePeers?.[0]?.color;
  const lockTitle = isInheritedLock
    ? t('layer.lockedByGroup')
    : isLocked
      ? t('layer.unlock')
      : t('layer.lock');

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
        {...dragHandleProps}
        title={isLocked ? lockTitle : t('layer.dragHandle')}
      >
        ⋮⋮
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
              {peer.name.slice(0, 1).toUpperCase()}
            </span>
          ))}
        </div>
      ) : null}
      <div className="layer-row-actions">
        <button
          className={`layer-icon-button layer-solo-button ${isSoloed ? 'active' : isEffectiveSolo ? 'effective' : ''}`}
          type="button"
          data-testid={`layer-solo-${deco.id}`}
          aria-pressed={isSoloed}
          title={isSoloed ? t('layer.unsolo') : t('layer.solo')}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onToggleSolo?.(deco.id);
          }}
        >
          <span className="material-icons" aria-hidden="true">
            {isSoloed || isEffectiveSolo ? 'center_focus_strong' : 'center_focus_weak'}
          </span>
        </button>
        <button
          className={`layer-icon-button layer-lock-button ${isLocked ? 'active' : ''} ${isInheritedLock ? 'inherited' : ''}`}
          type="button"
          data-testid={`layer-lock-${deco.id}`}
          aria-pressed={isLocked}
          disabled={isInheritedLock}
          title={lockTitle}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onToggleLock?.(deco.id);
          }}
        >
          <span className="material-icons" aria-hidden="true">
            {isLocked ? 'lock' : 'lock_open'}
          </span>
        </button>
        <button
          className="layer-icon-button"
          type="button"
          data-testid={`layer-visibility-${deco.id}`}
          title={deco.visible ? t('layer.hide') : t('layer.show')}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            if (event.altKey && onToggleSolo) {
              onToggleSolo(deco.id);
              return;
            }
            onToggleVisibility(deco.id);
          }}
        >
          {deco.visible ? '◉' : '○'}
        </button>
        <button
          className="layer-delete"
          type="button"
          data-testid={`layer-delete-${deco.id}`}
          disabled={isLocked}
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
}

export function ReferenceImageRow({
  row,
  isDragging = false,
  isLocked = false,
  dragHandleProps,
  onSelect,
  onToggleVisibility,
  onToggleLock,
  onDelete
}: {
  row: LayerRowModel;
  isDragging?: boolean;
  isLocked?: boolean;
  dragHandleProps?: DragHandleProps;
  onSelect(id: string): void;
  onToggleVisibility(id: string): void;
  onToggleLock?(id: string): void;
  onDelete(id: string): void;
}) {
  const image = row.referenceImage!;
  const lockTitle = isLocked ? t('layer.unlock') : t('layer.lock');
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
        {...dragHandleProps}
        title={isLocked ? lockTitle : t('layer.dragHandle')}
      >
        ⋮⋮
      </button>
      <div className="layer-thumb"><img src={image.src} alt="" width={50} height={50} /></div>
      <div className="layer-meta"><strong title={image.name}>{image.name}</strong></div>
      <div className="layer-row-actions">
        <button
          className={`layer-icon-button layer-lock-button ${isLocked ? 'active' : ''}`}
          type="button"
          data-testid={`reference-image-lock-${image.id}`}
          aria-pressed={isLocked}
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
          title={isLocked ? lockTitle : t('layer.delete')}
          onClick={(event) => { event.stopPropagation(); onDelete(image.id); }}
        >×</button>
      </div>
    </div>
  );
}

export function HeadRow({
  row,
  headLayer,
  headOptionId,
  isDragging = false,
  isSoloed = false,
  isEffectiveSolo = false,
  isSoloDimmed = false,
  isLocked = false,
  isInheritedLock = false,
  dragHandleProps,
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
  dragHandleProps?: DragHandleProps;
  remotePeers?: readonly RemotePeerPresence[];
  onSelect(id: string, additive: boolean): void;
  onToggleVisibility(id: string): void;
  onToggleSolo?(id: string): void;
  onToggleLock?(id: string): void;
}) {
  const option = optionById[headOptionId];
  const peerAccent = remotePeers?.[0]?.color;
  const lockTitle = isInheritedLock
    ? t('layer.lockedByGroup')
    : isLocked
      ? t('layer.unlock')
      : t('layer.lock');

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
        {...dragHandleProps}
        title={isLocked ? lockTitle : t('layer.headDrag')}
      >
        ⋮⋮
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
              {peer.name.slice(0, 1).toUpperCase()}
            </span>
          ))}
        </div>
      ) : null}
      <div className="layer-row-actions">
        <button
          className={`layer-icon-button layer-solo-button ${isSoloed ? 'active' : isEffectiveSolo ? 'effective' : ''}`}
          type="button"
          data-testid="layer-solo-head"
          aria-pressed={isSoloed}
          title={isSoloed ? t('layer.unsolo') : t('layer.solo')}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onToggleSolo?.(HEAD_LAYER_ID);
          }}
        >
          <span className="material-icons" aria-hidden="true">
            {isSoloed || isEffectiveSolo ? 'center_focus_strong' : 'center_focus_weak'}
          </span>
        </button>
        <button
          className={`layer-icon-button layer-lock-button ${isLocked ? 'active' : ''} ${isInheritedLock ? 'inherited' : ''}`}
          type="button"
          data-testid="layer-lock-head"
          aria-pressed={isLocked}
          disabled={isInheritedLock}
          title={lockTitle}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onToggleLock?.(HEAD_LAYER_ID);
          }}
        >
          <span className="material-icons" aria-hidden="true">
            {isLocked ? 'lock' : 'lock_open'}
          </span>
        </button>
        <button
          className="layer-icon-button"
          type="button"
          data-testid="layer-visibility-head"
          title={headLayer.visible === false ? t('layer.headShow') : t('layer.headHide')}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            if (event.altKey && onToggleSolo) {
              onToggleSolo(HEAD_LAYER_ID);
              return;
            }
            onToggleVisibility(HEAD_LAYER_ID);
          }}
        >
          {headLayer.visible === false ? '○' : '◉'}
        </button>
        <button className="layer-delete" type="button" data-testid="layer-delete-head" disabled title={t('layer.headCantDelete')}>
          ×
        </button>
      </div>
    </div>
  );
}

export function GroupHeaderRow({
  row,
  isDragging = false,
  isJoinTarget = false,
  isSoloed = false,
  isEffectiveSolo = false,
  isSoloDimmed = false,
  isLocked = false,
  isInheritedLock = false,
  dragHandleProps,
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
  dragHandleProps?: DragHandleProps;
  onSelectGroup(groupId: string, additive: boolean): void;
  onToggleGroupCollapsed(groupId: string): void;
  onToggleGroupVisibility(groupId: string): void;
  onToggleGroupSolo?(groupId: string): void;
  onToggleGroupLock?(groupId: string): void;
  onRenameGroup(groupId: string, name: string): void;
  onUngroup(groupId: string): void;
}) {
  const group = row.group!;
  const lockTitle = isInheritedLock
    ? t('layer.lockedByGroup')
    : isLocked
      ? t('layer.unlock')
      : t('layer.lock');
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(group.name);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!editing) setDraftName(group.name);
  }, [editing, group.name]);

  useEffect(() => {
    if (editing) {
      window.setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 0);
    }
  }, [editing]);

  const startEditing = () => {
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
        {...dragHandleProps}
        title={isLocked ? lockTitle : t('layer.groupDrag')}
      >
        ⋮⋮
      </button>
      <button
        className="group-toggle"
        type="button"
        data-testid={`group-toggle-${group.id}`}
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
          aria-label={t('layer.rename')}
          title={t('layer.rename')}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            startEditing();
          }}
        >
          <span className="material-icons" aria-hidden="true">
            edit
          </span>
        </button>
        <button
          className={`layer-icon-button layer-solo-button ${isSoloed ? 'active' : isEffectiveSolo ? 'effective' : ''}`}
          type="button"
          data-testid={`group-solo-${group.id}`}
          aria-pressed={isSoloed}
          title={isSoloed ? t('layer.unsolo') : t('layer.solo')}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onToggleGroupSolo?.(group.id);
          }}
        >
          <span className="material-icons" aria-hidden="true">
            {isSoloed || isEffectiveSolo ? 'center_focus_strong' : 'center_focus_weak'}
          </span>
        </button>
        <button
          className={`layer-icon-button layer-lock-button ${isLocked ? 'active' : ''} ${isInheritedLock ? 'inherited' : ''}`}
          type="button"
          data-testid={`group-lock-${group.id}`}
          aria-pressed={isLocked}
          disabled={isInheritedLock}
          title={lockTitle}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            onToggleGroupLock?.(group.id);
          }}
        >
          <span className="material-icons" aria-hidden="true">
            {isLocked ? 'lock' : 'lock_open'}
          </span>
        </button>
        <button
          className="layer-icon-button"
          type="button"
          data-testid={`group-visibility-${group.id}`}
          title={group.visible === false ? t('layer.groupShow') : t('layer.groupHide')}
          onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
            event.stopPropagation();
            if (event.altKey && onToggleGroupSolo) {
              onToggleGroupSolo(group.id);
              return;
            }
            onToggleGroupVisibility(group.id);
          }}
        >
          {group.visible === false ? '○' : '◉'}
        </button>
        <button
          className="layer-icon-button group-ungroup"
          type="button"
          data-testid={`group-ungroup-${group.id}`}
          disabled={isLocked}
          aria-label={isLocked ? lockTitle : t('layer.ungroup')}
          title={isLocked ? lockTitle : t('layer.ungroup')}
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
}
