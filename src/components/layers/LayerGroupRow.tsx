import { type CSSProperties, memo, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, useEffect, useRef, useState } from 'react';
import { t, useLocale } from '../../i18n';
import { LayerViewActionButtons } from './LayerActionButtons';
import { LayerDragHandle, type RowDragKeyDown, type RowDragPointerDown, resolveLockTitle } from './LayerRowShared';
import type { LayerGroupRowModel } from './layerListModels';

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
  row: LayerGroupRowModel;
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
  const { group } = row;
  const isStructureLocked = isLocked || hasLockedDescendant;
  const lockTitle = resolveLockTitle(isLocked, isInheritedLock);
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
      role="option"
      aria-selected={row.selected}
      tabIndex={0}
      onClick={(event: ReactMouseEvent<HTMLDivElement>) => onSelectGroup(group.id, event.ctrlKey || event.metaKey)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelectGroup(group.id, event.ctrlKey || event.metaKey);
        }
      }}
      data-group-id={group.id}
      data-testid={`group-row-${group.id}`}
      data-depth={Math.min(row.depth, 4)}
      data-locked={isLocked ? 'true' : undefined}
    >
      <LayerDragHandle
        className="group-drag-handle"
        testId={`group-drag-${group.id}`}
        rowId={row.rowId}
        disabled={isStructureLocked}
        isDragging={isDragging}
        title={dragTitle}
        onDragPointerDown={onDragPointerDown}
        onDragKeyDown={onDragKeyDown}
      />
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
            onChange={event => setDraftName(event.target.value)}
            onClick={event => event.stopPropagation()}
            onPointerDown={event => event.stopPropagation()}
            onKeyDown={handleEditKeyDown}
            onBlur={commitEditing}
            aria-label={t('layer.groupName')}
          />
        ) : (
          <strong
            onDoubleClick={event => {
              event.stopPropagation();
              startEditing();
            }}
          >
            {group.name}
          </strong>
        )}
        <span>{t('layer.groupLayers', { count: row.itemCount, plural: row.itemCount === 1 ? '' : 's' })}</span>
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
