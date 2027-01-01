import type { MutableRefObject } from 'react';
import { HEAD_LAYER_ID } from '../constants/layers';
import { findOptionByCode, optionById, partOptions } from '../data/options';
import { roleWithDeletedDecoration } from '../lib/editor/editorDecorationMutations';
import { makeCenteredDecoration } from '../lib/editor/editorImportMerge';
import { type InsertDraftSettings, insertDecorations, settingsForScope } from '../lib/editor/editorInsertSettings';
import { type BaseRoleAppearanceUpdate, selectionIdsForCommand } from '../lib/editor/editorRoleCommands';
import { syncGroups, touch } from '../lib/editor/editorRoleUtils';
import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import type { BodyPartTab, DecorationLayer, PartOption, PartTab, RoleDocument } from '../types/role';
import { useRoleDragCommands } from './useRoleDragCommands';
import { useRoleTransformCommands } from './useRoleTransformCommands';
import { useStableController } from './useStableController';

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
  commitDirectDecorationPatch(id: string, patch: Partial<DecorationLayer>, selectedIds: string[], commit: boolean): void;
  commitDirectVisibility(ids: readonly string[], visible: boolean): void;
  commitDirectToggleVisibility(id: string): void;
  applySilentTransformUpdate(updater: (current: RoleDocument) => RoleDocument): void;
  updateBaseRoleAppearance(update: BaseRoleAppearanceUpdate): void;
  withTransformHistory(action: () => void, restoreIds?: string[]): void;
  lockedLayerIds?: ReadonlySet<string>;
  lockedLayerIdsRef?: MutableRefObject<ReadonlySet<string>>;
}

export function useRoleDecorationCommands(options: UseRoleDecorationCommandsOptions) {
  const transformCommands = useRoleTransformCommands({
    role: options.role,
    roleRef: options.roleRef,
    activeRoleTxRef: options.activeRoleTxRef,
    selectedDecorationIds: options.selectedDecorationIds,
    stableSelectedIds: options.stableSelectedIds,
    baseSelectedDecorations: options.baseSelectedDecorations,
    selectedIdsRef: options.selectedIdsRef,
    commitDirectDecorationPatch: options.commitDirectDecorationPatch,
    applySilentTransformUpdate: options.applySilentTransformUpdate,
    withTransformHistory: options.withTransformHistory,
    lockedLayerIds: options.lockedLayerIds,
    lockedLayerIdsRef: options.lockedLayerIdsRef
  });
  const dragCommands = useRoleDragCommands({
    roleRef: options.roleRef,
    stableSelectedIds: options.stableSelectedIds,
    selectedIdsRef: options.selectedIdsRef,
    commitDirectTranslate: options.commitDirectTranslate,
    lockedLayerIdsRef: options.lockedLayerIdsRef
  });

  const actions = useStableController(options, get => {
    const choosePart = (tab: PartTab, option: PartOption) => {
      const { insertDraftSettings, roleRef, commitRole, lockedLayerIdsRef, updateBaseRoleAppearance } = get();
      if (tab === 'deco') {
        const deco = makeCenteredDecoration(option);
        const settings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.palette);
        commitRole(insertDecorations(roleRef.current, [deco], settings), [deco.id]);
        return;
      }
      if (tab === 'head' && lockedLayerIdsRef?.current.has(HEAD_LAYER_ID)) return;
      updateBaseRoleAppearance({ type: 'part', tab, option });
    };

    return {
      choosePart,
      updatePartById(tab: BodyPartTab, optionId: string) {
        const option = optionById[optionId] ?? findOptionByCode(tab, optionId) ?? partOptions[tab][0];
        choosePart(tab, option);
      },
      setSelectedVisible(visible: boolean) {
        const { commitDirectVisibility, selectedDecorationIds } = get();
        commitDirectVisibility(selectedDecorationIds, visible);
      },
      toggleDecorationVisibility(id: string) {
        get().commitDirectToggleVisibility(id);
      },
      deleteDecoration(id: string) {
        const { lockedLayerIdsRef, roleRef, commitRole, selectedIdsRef } = get();
        if (lockedLayerIdsRef?.current.has(id)) return;
        const current = roleRef.current;
        const nextRole = roleWithDeletedDecoration(current, id);
        if (nextRole === current) return;
        commitRole(
          syncGroups(touch(nextRole)),
          selectedIdsRef.current.filter(item => item !== id)
        );
      },
      deleteSelected() {
        const { lockedLayerIdsRef, stableSelectedIds, selectedIdsRef, commitSelectedDeletion } = get();
        const locked = lockedLayerIdsRef?.current;
        const ids = selectionIdsForCommand(stableSelectedIds, selectedIdsRef.current);
        const unlockedIds = locked?.size ? ids.filter(id => !locked.has(id)) : ids;
        if (!unlockedIds.length) return;
        commitSelectedDeletion(unlockedIds);
      }
    };
  });

  return {
    ...transformCommands,
    ...dragCommands,
    ...actions
  };
}
