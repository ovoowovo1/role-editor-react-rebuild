import { useMemo } from 'react';
import { filterPartOptionsByCamp } from '../mock/options';
import type { DecorationLayer, RoleDocument } from '../types/role';
import { hasGroupableSelectedLayerIds } from '../lib/editor/headLayerMutations';
import { HEAD_LAYER_ID } from '../constants/layers';

export function useEditorDerivedState({
  role,
  selectedLayerIds,
  selectedDecorationIds,
  stableSelectedDecorations
}: {
  role: RoleDocument;
  selectedLayerIds: string[];
  selectedDecorationIds: string[];
  stableSelectedDecorations: DecorationLayer[];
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
  const canGroupSelected = useMemo(
    () => hasGroupableSelectedLayerIds(role.groups ?? [], selectedDecorationIds, headLayerSelected),
    [role.groups, selectedDecorationIds, headLayerSelected]
  );
  const canMergeSelected = stableSelectedDecorations.length > 0;

  return {
    visibleOptionsByTab,
    canGroupSelected,
    canMergeSelected
  };
}
