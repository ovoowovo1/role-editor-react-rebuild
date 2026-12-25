import { useMemo } from 'react';
import { filterPartOptionsByCamp } from '../mock/options';
import type { DecorationLayer, RoleDocument } from '../types/role';
import { membersForGroup } from '../lib/editor/groupTree';
import { hasGroupableSelectedLayerIds } from '../lib/editor/headLayerMutations';
import { HEAD_LAYER_ID } from '../constants/layers';

export function useEditorDerivedState({
  role,
  selectedLayerIds,
  selectedDecorationIds,
  stableSelectedDecorations,
  lockedLayerIds,
  lockedGroupIds
}: {
  role: RoleDocument;
  selectedLayerIds: string[];
  selectedDecorationIds: string[];
  stableSelectedDecorations: DecorationLayer[];
  lockedLayerIds?: ReadonlySet<string>;
  lockedGroupIds?: ReadonlySet<string>;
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
    const groups = role.groups ?? [];
    if (lockedGroupIds?.size && selectedLayerIds.length) {
      const selectedSet = new Set(selectedLayerIds);
      for (const group of groups) {
        if (!lockedGroupIds.has(group.id)) continue;
        for (const member of membersForGroup(group)) {
          if (member.type === 'layer' && selectedSet.has(member.id)) return false;
        }
      }
    }
    return hasGroupableSelectedLayerIds(groups, selectedDecorationIds, headLayerSelected);
  }, [role.groups, selectedDecorationIds, selectedLayerIds, headLayerSelected, lockedLayerIds, lockedGroupIds]);
  const canMergeSelected = stableSelectedDecorations.length > 0;

  return {
    visibleOptionsByTab,
    canGroupSelected,
    canMergeSelected
  };
}
