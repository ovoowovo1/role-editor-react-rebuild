import {
  forwardRef,
  memo,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type UIEvent as ReactUIEvent
} from 'react';
import { t, useLocale } from '../../i18n';
import { getDevTestHooks } from '../../lib/dev/testHooks';
import { useEditorStore } from '../../store/editorStore';
import { GROUP_ROW_PREFIX, HEAD_LAYER_ID, HEAD_ROW_ID, ITEM_ROW_PREFIX } from '../../constants/layers';
import { REFERENCE_IMAGE_LAYER_PREFIX } from '../../types/referenceImage';
import type { RemotePeerPresence } from '../../types/collab';
import type { DecorationGroup, DecorationLayer, HeadLayerTransform } from '../../types/role';
import type { ReferenceImageLayer } from '../../types/referenceImage';
import type { LayerReorderOptions } from '../../lib/editor/editorLayerDrag';
import { ancestorGroupIdsWithLockedDescendants, type ResolvedLayerViewState } from '../../lib/editor/layerViewState';
import { GroupHeaderRow, HeadRow, LayerItemRow, ReferenceImageRow } from './LayerRows';
import { applyLayerSelection, projectLayerRows, type LayerRowSnapshot, createLayerSelectionState, mergeReferenceImageRows } from './layerListModels';
import { SelectLayerDialog } from './SelectLayerDialog';
import { useLayerListDrag } from './useLayerListDrag';
import { useLayerListScrollToSelected } from './useLayerListScrollToSelected';
import { sameDecorationListInput, sameDecorationRow, sameReferenceImageRow, useStableLayerListInput } from './useStableLayerListInput';
import {
  VIRTUAL_DRAG_OVERSCAN_ROWS,
  buildVirtualGeometry,
  updateVirtualWindow,
  virtualItemsInWindow,
  type VirtualLayerRow,
  type VirtualWindow
} from './layerListVirtualization';

export interface LayerListViewActions {
  toggleSoloLayer(id: string): void;
  toggleSoloGroup(groupId: string): void;
  clearAllSolo(): void;
  toggleLockLayer(id: string): void;
  toggleLockGroup(groupId: string): void;
  toggleLockReferenceImage(id: string): void;
  unlockAllLayers(): void;
}

export interface LayerListActions {
  onSelect(id: string, additive: boolean): void;
  onSelectMany?(ids: string[]): void;
  onSelectGroup(groupId: string, additive: boolean): void;
  onGroupSelected(): void;
  onToggleGroupCollapsed?(groupId: string): void;
  onToggleGroupVisibility(groupId: string): void;
  onRenameGroup(groupId: string, name: string): void;
  onUngroup(groupId: string): void;
  onReorder(activeId: string, overId: string, options?: LayerReorderOptions): void;
  onToggleVisibility(id: string): void;
  onDelete(id: string): void;
  onClearSelection(): void;
  onSelectReferenceImage?(id: string): void;
  onToggleReferenceImageVisibility?(id: string): void;
  onDeleteReferenceImage?(id: string): void;
}

export interface LayerListProps {
  decorations?: readonly DecorationLayer[];
  headLayer?: HeadLayerTransform;
  roleLayerOrder?: readonly string[];
  headOptionId?: string;
  groups?: DecorationGroup[];
  collapsedGroupIds?: ReadonlySet<string>;
  selectedIds: string[];
  referenceImages?: ReferenceImageLayer[];
  selectedReferenceImageId?: string | null;
  layerOrder?: readonly string[];
  remotePeersByLayerId?: ReadonlyMap<string, readonly RemotePeerPresence[]>;
  canGroupSelected: boolean;
  layerView?: ResolvedLayerViewState;
  layerViewActions?: LayerListViewActions;
  actions: LayerListActions;
}

const EMPTY_REFERENCE_IMAGES: ReferenceImageLayer[] = [];
const EMPTY_LAYER_ORDER: readonly string[] = [];
const EMPTY_COLLAPSED_GROUP_IDS: ReadonlySet<string> = new Set();
const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const LAYER_SPACER: VirtualLayerRow = {
  key: 'layer-spacer',
  rowId: 'layer-spacer',
  type: 'spacer',
  selected: false
};

export interface LayerListHandle {
  scrollToSelected(): void;
}

export const LayerList = memo(
  forwardRef<LayerListHandle, LayerListProps>(function LayerList(
    {
      decorations: decorationsProp,
      headLayer: headLayerProp,
      roleLayerOrder: roleLayerOrderProp,
      headOptionId: headOptionIdProp,
      groups: groupsProp,
      collapsedGroupIds: collapsedGroupIdsProp,
      selectedIds,
      referenceImages = EMPTY_REFERENCE_IMAGES,
      selectedReferenceImageId = null,
      layerOrder = EMPTY_LAYER_ORDER,
      remotePeersByLayerId,
      canGroupSelected,
      layerView,
      layerViewActions,
      actions
    }: LayerListProps,
    ref
  ) {
    useLocale();
    const storeDecorations = useEditorStore(state => state.role.decorations);
    const storeHeadLayer = useEditorStore(state => state.role.headLayer);
    const storeRoleLayerOrder = useEditorStore(state => state.role.layerOrder);
    const storeHeadOptionId = useEditorStore(state => state.role.parts.head);
    const storeGroups = useEditorStore(state => state.role.groups);
    const storeCollapsedGroupIds = useEditorStore(state => state.collapsedGroupIds);
    const storeToggleGroupCollapsed = useEditorStore(state => state.toggleGroupCollapsed);

    const decorations = decorationsProp ?? storeDecorations;
    const headLayer = headLayerProp ?? storeHeadLayer;
    const roleLayerOrder = roleLayerOrderProp ?? storeRoleLayerOrder;
    const headOptionId = headOptionIdProp ?? storeHeadOptionId;
    const groups = groupsProp ?? storeGroups ?? [];
    const collapsedGroupIds = collapsedGroupIdsProp ?? storeCollapsedGroupIds ?? EMPTY_COLLAPSED_GROUP_IDS;

    const {
      onSelect,
      onSelectMany,
      onSelectGroup,
      onGroupSelected,
      onToggleGroupCollapsed = storeToggleGroupCollapsed,
      onToggleGroupVisibility,
      onRenameGroup,
      onUngroup,
      onReorder,
      onToggleVisibility,
      onDelete,
      onClearSelection,
      onSelectReferenceImage = () => undefined,
      onToggleReferenceImageVisibility = () => undefined,
      onDeleteReferenceImage = () => undefined
    } = actions;
    const isSoloActive = layerView?.isSoloActive ?? false;
    const soloCount = layerView?.soloCount ?? 0;
    const activeSoloLayerIds = layerView?.activeSoloLayerIds ?? EMPTY_ID_SET;
    const activeSoloGroupIds = layerView?.activeSoloGroupIds ?? EMPTY_ID_SET;
    const effectiveSoloLayerIds = layerView?.effectiveSoloLayerIds ?? EMPTY_ID_SET;
    const effectiveSoloGroupIds = layerView?.effectiveSoloGroupIds ?? EMPTY_ID_SET;
    const hasAnyLocked = layerView?.hasAnyLocked ?? false;
    const lockedCount = layerView?.lockedCount ?? 0;
    const effectiveLockedLayerIds = layerView?.effectiveLockedLayerIds ?? EMPTY_ID_SET;
    const effectiveLockedGroupIds = layerView?.effectiveLockedGroupIds ?? EMPTY_ID_SET;
    const inheritedLockedLayerIds = layerView?.inheritedLockedLayerIds ?? EMPTY_ID_SET;
    const inheritedLockedGroupIds = layerView?.inheritedLockedGroupIds ?? EMPTY_ID_SET;
    const lockedReferenceImageIds = layerView?.activeLockedReferenceImageIds ?? EMPTY_ID_SET;
    const onToggleSoloLayer = layerViewActions?.toggleSoloLayer;
    const onToggleSoloGroup = layerViewActions?.toggleSoloGroup;
    const onClearAllSolo = layerViewActions?.clearAllSolo;
    const onToggleLockLayer = layerViewActions?.toggleLockLayer;
    const onToggleLockGroup = layerViewActions?.toggleLockGroup;
    const onToggleLockReferenceImage = layerViewActions?.toggleLockReferenceImage;
    const onUnlockAllLayers = layerViewActions?.unlockAllLayers;
    if (import.meta.env.DEV) getDevTestHooks()?.onLayerListRender?.();
    const [selectItemsOpen, setSelectItemsOpen] = useState(false);
    const closeSelectItems = useCallback(() => setSelectItemsOpen(false), []);
    const [viewportWindow, setViewportWindow] = useState<VirtualWindow>(() => ({
      startIndex: 0,
      endIndex: VIRTUAL_DRAG_OVERSCAN_ROWS + 1
    }));
    const scrollRef = useRef<HTMLDivElement | null>(null);

    const decorationRows = useStableLayerListInput(decorations, sameDecorationRow, sameDecorationListInput);
    const imageRows = useStableLayerListInput(referenceImages, sameReferenceImageRow);
    const committedRows = useRef<LayerRowSnapshot | undefined>(undefined);
    const rowSnapshot = useMemo(
      () => projectLayerRows({ decorations: decorationRows, groups, roleLayerOrder, collapsedGroupIds }, committedRows.current),
      [collapsedGroupIds, decorationRows, groups, roleLayerOrder]
    );
    useLayoutEffect(() => {
      committedRows.current = rowSnapshot;
    }, [rowSnapshot]);
    const rowModels = rowSnapshot.rows;

    const selectableLayerNumbers = useMemo(
      () =>
        selectItemsOpen
          ? rowModels
              .filter(row => row.type === 'head' || row.type === 'item')
              .map(row => ({
                number: (row.index ?? 0) + 1,
                id: row.type === 'head' ? HEAD_LAYER_ID : (row.deco?.id ?? '')
              }))
              .filter(row => row.id)
          : [],
      [rowModels, selectItemsOpen]
    );

    const selectLayerIds = useCallback(
      (ids: string[]) => {
        if (onSelectMany) {
          onSelectMany(ids);
        } else {
          onClearSelection();
          ids.forEach((id, index) => {
            onSelect(id, index > 0);
          });
        }
      },
      [onClearSelection, onSelect, onSelectMany]
    );

    const layerCount = decorations.length + 1 + referenceImages.length;
    const effectiveLayerOrder = imageRows.length ? layerOrder : EMPTY_LAYER_ORDER;
    const virtualRows = useMemo<VirtualLayerRow[]>(
      () => [...mergeReferenceImageRows(rowModels, imageRows, effectiveLayerOrder), LAYER_SPACER],
      [effectiveLayerOrder, imageRows, rowModels]
    );
    const virtualGeometry = useMemo(() => buildVirtualGeometry(virtualRows), [virtualRows]);
    const { totalHeight, offsets, heights, rowIndexById, draggableTargets } = virtualGeometry;

    const ancestorLockedGroupIds = useMemo(
      () => ancestorGroupIdsWithLockedDescendants(groups, effectiveLockedLayerIds, effectiveLockedGroupIds),
      [effectiveLockedGroupIds, effectiveLockedLayerIds, groups]
    );

    const updateWindow = useCallback(
      (scrollTop: number, viewportHeight: number) => {
        setViewportWindow(previous => updateVirtualWindow(previous, virtualGeometry, scrollTop, viewportHeight, VIRTUAL_DRAG_OVERSCAN_ROWS));
      },
      [virtualGeometry]
    );

    const handleScroll = useCallback(
      (event: ReactUIEvent<HTMLDivElement>) => {
        const { scrollTop, clientHeight } = event.currentTarget;
        updateWindow(scrollTop, clientHeight);
      },
      [updateWindow]
    );

    const isRowLocked = useCallback(
      (rowId: string): boolean => {
        if (rowId === HEAD_ROW_ID) return effectiveLockedLayerIds.has(HEAD_LAYER_ID);
        if (rowId.startsWith(GROUP_ROW_PREFIX)) {
          const groupId = rowId.slice(GROUP_ROW_PREFIX.length);
          return effectiveLockedGroupIds.has(groupId) || ancestorLockedGroupIds.has(groupId);
        }
        if (rowId.startsWith(ITEM_ROW_PREFIX)) {
          return effectiveLockedLayerIds.has(rowId.slice(ITEM_ROW_PREFIX.length));
        }
        if (rowId.startsWith(REFERENCE_IMAGE_LAYER_PREFIX)) {
          return lockedReferenceImageIds.has(rowId.slice(REFERENCE_IMAGE_LAYER_PREFIX.length));
        }
        return false;
      },
      [ancestorLockedGroupIds, effectiveLockedGroupIds, effectiveLockedLayerIds, lockedReferenceImageIds]
    );

    const { dragState, insertionIndicatorTop, joinTargetGroupId, handleDragPointerDown, handleDragKeyDown } = useLayerListDrag({
      scrollRef,
      virtualRows,
      offsets,
      heights,
      rowIndexById,
      draggableTargets,
      groups,
      collapsedGroupIds,
      lockedGroupIds: effectiveLockedGroupIds,
      isRowLocked,
      onReorder
    });
    const visibleStructureItems = useMemo(
      () => virtualItemsInWindow(virtualRows, virtualGeometry, viewportWindow),
      [viewportWindow, virtualGeometry, virtualRows]
    );
    const selectionState = useMemo(() => createLayerSelectionState(selectedIds), [selectedIds]);
    const visibleItems = useMemo(
      () =>
        visibleStructureItems.map(item =>
          item.row.type === 'spacer'
            ? item
            : {
                ...item,
                row:
                  item.row.type === 'reference-image'
                    ? item.row.referenceImage?.id === selectedReferenceImageId
                      ? { ...item.row, selected: true }
                      : item.row
                    : applyLayerSelection(item.row, selectionState)
              }
        ),
      [selectedReferenceImageId, selectionState, visibleStructureItems]
    );

    const handleBlankListClick = useCallback(
      (event: ReactMouseEvent<HTMLDivElement>) => {
        if ((!selectedIds.length && !selectedReferenceImageId) || dragState) return;
        const target = event.target;
        if (!(target instanceof Element)) return;
        const interactiveTarget = target.closest('.layer-row, .layer-group, button, input, textarea, select, [role="dialog"]');
        if (interactiveTarget) return;
        onClearSelection();
      },
      [dragState, onClearSelection, selectedIds.length, selectedReferenceImageId]
    );

    const updateSizeRef = useRef<() => void>(() => undefined);
    useLayoutEffect(() => {
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;
      const updateSize = () => {
        const viewportHeight = scrollEl.clientHeight;
        const maxScrollTop = Math.max(0, scrollEl.scrollHeight - viewportHeight);
        if (scrollEl.scrollTop > maxScrollTop) scrollEl.scrollTop = maxScrollTop;
        updateWindow(scrollEl.scrollTop, viewportHeight);
      };

      updateSizeRef.current = updateSize;
      updateSize();
    }, [updateWindow]);

    const scrollToSelected = useLayerListScrollToSelected({
      scrollRef,
      decorations,
      roleLayerOrder,
      groups,
      collapsedGroupIds,
      selectedIds,
      selectedReferenceImageId,
      rowIndexById,
      offsets,
      heights,
      totalHeight,
      updateWindow,
      onToggleGroupCollapsed
    });

    useImperativeHandle(ref, () => ({ scrollToSelected }), [scrollToSelected]);

    useLayoutEffect(() => {
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;
      const resizeObserver = new ResizeObserver(() => updateSizeRef.current());
      resizeObserver.observe(scrollEl);
      return () => resizeObserver.disconnect();
    }, []);

    return (
      <aside className="edit-list" aria-label={t('layers.title')}>
        <div className="layer-list-title">
          <strong>{t('layers.title')}</strong>
          <span>{layerCount}</span>
        </div>
        <div className="layer-tools">
          <button type="button" data-testid="group-selected-button" disabled={!canGroupSelected} onClick={onGroupSelected} title={t('layers.groupTitle')}>
            {t('layers.group')}
          </button>
          <button type="button" onClick={() => setSelectItemsOpen(true)} title={t('layers.selectTitle')}>
            {t('layers.select')}
          </button>
          <small>{groups.length ? t('layers.hintGroups', { count: groups.length, plural: groups.length === 1 ? '' : 's' }) : t('layers.hintNoGroups')}</small>
        </div>
        {isSoloActive || hasAnyLocked ? (
          <div className="layer-view-banner" role="status" aria-live="polite">
            {isSoloActive ? (
              <div className="layer-view-banner-item solo">
                <span>{t('layers.soloActiveCount', { count: soloCount })}</span>
                <button type="button" data-testid="clear-all-solo-button" onClick={onClearAllSolo}>
                  {t('layers.clearAllSolo')}
                </button>
              </div>
            ) : null}
            {hasAnyLocked ? (
              <div className="layer-view-banner-item lock">
                <span>{t('layers.lockedCount', { count: lockedCount })}</span>
                <button type="button" data-testid="unlock-all-layers-button" onClick={onUnlockAllLayers}>
                  {t('layers.unlockAll')}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* biome-ignore lint/a11y/noStaticElementInteractions: Blank-space deselection on the scroll surface; child controls remain interactive. */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: The global Escape shortcut already provides keyboard deselection. */}
        <div
          ref={scrollRef}
          className="layer-list-scroll"
          data-testid="layer-list-scroll"
          title={t('layers.clearSelection')}
          onClick={handleBlankListClick}
          onScroll={handleScroll}
        >
          <div className="layer-list-virtual-space" style={{ height: totalHeight }}>
            {insertionIndicatorTop != null ? (
              <div className="layer-list-drop-indicator" style={{ transform: `translateY(${insertionIndicatorTop}px)` }} />
            ) : null}
            {visibleItems.map(({ row, top, height }) => (
              <div
                key={row.key}
                className="layer-list-virtual-row"
                style={{
                  height,
                  transform: `translateY(${top}px)`
                }}
              >
                {row.type === 'reference-image' && row.referenceImage ? (
                  <ReferenceImageRow
                    row={row}
                    isDragging={dragState?.activeRowId === row.rowId}
                    isLocked={lockedReferenceImageIds.has(row.referenceImage.id)}
                    onDragPointerDown={handleDragPointerDown}
                    onDragKeyDown={handleDragKeyDown}
                    onSelect={onSelectReferenceImage}
                    onToggleVisibility={onToggleReferenceImageVisibility}
                    onToggleLock={onToggleLockReferenceImage}
                    onDelete={onDeleteReferenceImage}
                  />
                ) : row.type === 'group' && row.group ? (
                  <GroupHeaderRow
                    row={row}
                    isDragging={dragState?.activeRowId === row.rowId}
                    isJoinTarget={joinTargetGroupId === row.group.id}
                    isSoloed={activeSoloGroupIds.has(row.group.id)}
                    isEffectiveSolo={effectiveSoloGroupIds.has(row.group.id)}
                    isSoloDimmed={isSoloActive && !effectiveSoloGroupIds.has(row.group.id)}
                    isLocked={effectiveLockedGroupIds.has(row.group.id)}
                    isInheritedLock={inheritedLockedGroupIds.has(row.group.id)}
                    hasLockedDescendant={ancestorLockedGroupIds.has(row.group.id)}
                    onDragPointerDown={handleDragPointerDown}
                    onDragKeyDown={handleDragKeyDown}
                    onSelectGroup={onSelectGroup}
                    onToggleGroupCollapsed={onToggleGroupCollapsed}
                    onToggleGroupVisibility={onToggleGroupVisibility}
                    onToggleGroupSolo={onToggleSoloGroup}
                    onToggleGroupLock={onToggleLockGroup}
                    onRenameGroup={onRenameGroup}
                    onUngroup={onUngroup}
                  />
                ) : row.type === 'head' ? (
                  <HeadRow
                    row={row}
                    headVisible={headLayer.visible !== false}
                    headOptionId={headOptionId}
                    isDragging={dragState?.activeRowId === row.rowId}
                    isSoloed={activeSoloLayerIds.has(HEAD_LAYER_ID)}
                    isEffectiveSolo={effectiveSoloLayerIds.has(HEAD_LAYER_ID)}
                    isSoloDimmed={isSoloActive && !effectiveSoloLayerIds.has(HEAD_LAYER_ID)}
                    isLocked={effectiveLockedLayerIds.has(HEAD_LAYER_ID)}
                    isInheritedLock={inheritedLockedLayerIds.has(HEAD_LAYER_ID)}
                    onDragPointerDown={handleDragPointerDown}
                    onDragKeyDown={handleDragKeyDown}
                    remotePeers={remotePeersByLayerId?.get(HEAD_LAYER_ID)}
                    onSelect={onSelect}
                    onToggleVisibility={onToggleVisibility}
                    onToggleSolo={onToggleSoloLayer}
                    onToggleLock={onToggleLockLayer}
                  />
                ) : row.type === 'item' && row.deco ? (
                  <LayerItemRow
                    row={row}
                    isDragging={dragState?.activeRowId === row.rowId}
                    isSoloed={activeSoloLayerIds.has(row.deco.id)}
                    isEffectiveSolo={effectiveSoloLayerIds.has(row.deco.id)}
                    isSoloDimmed={isSoloActive && !effectiveSoloLayerIds.has(row.deco.id)}
                    isLocked={effectiveLockedLayerIds.has(row.deco.id)}
                    isInheritedLock={inheritedLockedLayerIds.has(row.deco.id)}
                    onDragPointerDown={handleDragPointerDown}
                    onDragKeyDown={handleDragKeyDown}
                    remotePeers={remotePeersByLayerId?.get(row.deco.id)}
                    onSelect={onSelect}
                    onToggleVisibility={onToggleVisibility}
                    onToggleSolo={onToggleSoloLayer}
                    onToggleLock={onToggleLockLayer}
                    onDelete={onDelete}
                  />
                ) : null}
              </div>
            ))}
          </div>
        </div>

        {selectItemsOpen ? (
          <SelectLayerDialog open={selectItemsOpen} selectableLayerNumbers={selectableLayerNumbers} onConfirm={selectLayerIds} onClose={closeSelectItems} />
        ) : null}
      </aside>
    );
  })
);
