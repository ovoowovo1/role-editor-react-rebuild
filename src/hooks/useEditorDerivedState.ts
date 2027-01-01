import { useMemo } from 'react';
import { filterPartOptionsByCamp } from '../mock/options';
import type { RoleDocument } from '../types/role';
import { hasGroupableSelectedLayerIds } from '../lib/editor/headLayerMutations';
import { HEAD_LAYER_ID } from '../constants/layers';

export function useEditorDerivedState({
  role,
  selectedLayerIds,
  selectedDecorationIds,
  lockedLayerIds
}: {
  role: RoleDocument;
  selectedLayerIds: string[];
  selectedDecorationIds: string[];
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

  return useMemo(
    () => ({
      visibleOptionsByTab,
      canGroupSelected
    }),
    [visibleOptionsByTab, canGroupSelected]
  );
}
