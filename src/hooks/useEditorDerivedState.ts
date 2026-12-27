import { useMemo } from 'react';
import { filterPartOptionsByCamp } from '../mock/options';
import type { DecorationLayer, RoleDocument } from '../types/role';
import { hasGroupableSelectedLayerIds } from '../lib/editor/headLayerMutations';
import { HEAD_LAYER_ID } from '../constants/layers';

export function useEditorDerivedState({
  role,
  selectedLayerIds,
  selectedDecorationIds,
  stableSelectedDecorations,
  lockedLayerIds
}: {
  role: RoleDocument;
  selectedLayerIds: string[];
  selectedDecorationIds: string[];
  stableSelectedDecorations: DecorationLayer[];
  lockedLayerIds?: ReadonlySet<string>;
}) {
  const visibleOptionsByTab = useMemo(
    () => ({
      deco: filterPartOptionsByCamp('deco', role.camp),
      head: filterPartOptionsByCamp('head', role.camp),
      hand: filterPartOptionsByCamp('hand', role.camp),
      foot: filterPartOptionsByCamp('foot', role.camp),
      cape: filterPartOptionsByCamp('cape', role.camp)
    }),
    [role.camp]
  );
  const headLayerSelected = selectedLayerIds.includes(HEAD_LAYER_ID);
  const canGroupSelected = useMemo(() => {
    if (lockedLayerIds?.size && selectedLayerIds.some((id) => lockedLayerIds.has(id))) {
      return false;
    }
    return hasGroupableSelectedLayerIds(role.groups ?? [], selectedDecorationIds, headLayerSelected);
  }, [role.groups, selectedDecorationIds, selectedLayerIds, headLayerSelected, lockedLayerIds]);
  const canMergeSelected = stableSelectedDecorations.length > 0;

  return useMemo(
    () => ({
      visibleOptionsByTab,
      canGroupSelected,
      canMergeSelected
    }),
    [visibleOptionsByTab, canGroupSelected, canMergeSelected]
  );
}
