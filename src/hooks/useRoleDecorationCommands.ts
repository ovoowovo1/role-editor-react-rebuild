import { useCallback, useMemo } from 'react';
import type { MutableRefObject } from 'react';
import { HEAD_LAYER_ID } from '../constants/layers';
import { findOptionByCode, optionById, partOptions } from '../mock/options';
import type { BodyPartTab, DecorationLayer, PartOption, PartTab, RoleDocument } from '../types/role';
import { roleWithDeletedDecoration } from '../lib/editor/editorDecorationMutations';
import { syncGroups, touch } from '../lib/editor/editorRoleUtils';
import { insertDecorations, settingsForScope, type InsertDraftSettings } from '../lib/editor/editorInsertSettings';
import { makeCenteredDecoration } from '../lib/editor/editorImportMerge';
import {
  type BaseRoleAppearanceUpdate,
  selectionIdsForCommand
} from '../lib/editor/editorRoleCommands';
import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import { useRoleDragCommands } from './useRoleDragCommands';
import { useRoleTransformCommands } from './useRoleTransformCommands';

interface UseRoleDecorationCommandsOptions {
  role: RoleDocument;
  roleRef: MutableRefObject<RoleDocument>;
  activeRoleTxRef: { readonly current: ActiveRoleTransaction | null };
  insertDraftSettings: InsertDraftSettings;
  selectedDecorationIds: string[];
  stableSelectedIds: string[];
  baseSelectedDecorations: DecorationLayer[];
  selectedIdsRef: MutableRefObject<string[]>;
  commitRole(nextRole: RoleDocument, afterSelectionIds?: string[]): void;
  commitSelectedDeletion(ids: string[]): void;
  commitDirectTranslate(ids: readonly string[], dx: number, dy: number, selectionIds: string[]): void;
  commitDirectDecorationPatch(
    id: string,
    patch: Partial<DecorationLayer>,
    selectedIds: string[],
    commit: boolean
  ): void;
  commitDirectVisibility(ids: readonly string[], visible: boolean): void;
  commitDirectToggleVisibility(id: string): void;
  applySilentTransformUpdate(updater: (current: RoleDocument) => RoleDocument): void;
  updateBaseRoleAppearance(update: BaseRoleAppearanceUpdate): void;
  withTransformHistory(action: () => void, restoreIds?: string[]): void;
  lockedLayerIds?: ReadonlySet<string>;
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
}

export function useRoleDecorationCommands({
  role,
  roleRef,
  activeRoleTxRef,
  insertDraftSettings,
  selectedDecorationIds,
  stableSelectedIds,
  baseSelectedDecorations,
  selectedIdsRef,
  commitRole,
  commitSelectedDeletion,
  commitDirectTranslate,
  commitDirectDecorationPatch,
  commitDirectVisibility,
  commitDirectToggleVisibility,
  applySilentTransformUpdate,
  updateBaseRoleAppearance,
  withTransformHistory,
  lockedLayerIds,
  lockedLayerIdsRef
}: UseRoleDecorationCommandsOptions) {
  const transformCommands = useRoleTransformCommands({
    role,
    roleRef,
    activeRoleTxRef,
    selectedDecorationIds,
    stableSelectedIds,
    baseSelectedDecorations,
    selectedIdsRef,
    commitDirectDecorationPatch,
    applySilentTransformUpdate,
    withTransformHistory,
    lockedLayerIds,
    lockedLayerIdsRef
  });
  const dragCommands = useRoleDragCommands({
    roleRef,
    stableSelectedIds,
    selectedIdsRef,
    commitDirectTranslate,
    lockedLayerIdsRef
  });

  const choosePart = useCallback(
    (tab: PartTab, option: PartOption) => {
      if (tab === 'deco') {
        const deco = makeCenteredDecoration(option);
        const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.palette);
        const nextRole = insertDecorations(roleRef.current, [deco], settings);
        commitRole(nextRole, [deco.id]);
        return;
      }
      if (tab === 'head' && lockedLayerIdsRef?.current.has(HEAD_LAYER_ID)) return;
      updateBaseRoleAppearance({ type: 'part', tab, option });
    },
    [commitRole, insertDraftSettings, lockedLayerIdsRef, roleRef, updateBaseRoleAppearance]
  );

  const updatePartById = useCallback(
    (tab: BodyPartTab, optionId: string) => {
      const option = optionById[optionId] ?? findOptionByCode(tab, optionId) ?? partOptions[tab][0];
      choosePart(tab, option);
    },
    [choosePart]
  );

  const setSelectedVisible = useCallback(
    (visible: boolean) => {
      commitDirectVisibility(selectedDecorationIds, visible);
    },
    [commitDirectVisibility, selectedDecorationIds]
  );

  const toggleDecorationVisibility = useCallback(
    (id: string) => {
      commitDirectToggleVisibility(id);
    },
    [commitDirectToggleVisibility]
  );

  const deleteDecoration = useCallback(
    (id: string) => {
      if (lockedLayerIdsRef?.current.has(id)) return;
      const current = roleRef.current;
      const nextRole = roleWithDeletedDecoration(current, id);
      if (nextRole === current) return;
      commitRole(syncGroups(touch(nextRole)), selectedIdsRef.current.filter((item) => item !== id));
    },
    [commitRole, lockedLayerIdsRef, roleRef, selectedIdsRef]
  );

  const deleteSelected = useCallback(() => {
    const locked = lockedLayerIdsRef?.current;
    const ids = selectionIdsForCommand(stableSelectedIds, selectedIdsRef.current);
    const unlockedIds = locked?.size ? ids.filter((id) => !locked.has(id)) : ids;
    if (!unlockedIds.length) return;
    commitSelectedDeletion(unlockedIds);
  }, [commitSelectedDeletion, lockedLayerIdsRef, selectedIdsRef, stableSelectedIds]);

  return useMemo(
    () => ({
      ...transformCommands,
      ...dragCommands,
      choosePart,
      updatePartById,
      setSelectedVisible,
      toggleDecorationVisibility,
      deleteDecoration,
      deleteSelected
    }),
    [
      choosePart,
      deleteDecoration,
      deleteSelected,
      dragCommands,
      setSelectedVisible,
      toggleDecorationVisibility,
      transformCommands,
      updatePartById
    ]
  );
}
