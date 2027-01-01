import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { ActiveRoleTransaction } from '../lib/editor/roleTransactionDraft';
import type { RoleCollabBridge } from '../types/collab';
import type { RoleDocument } from '../types/role';
import type { GlobalHistoryController } from './useGlobalHistory';

export interface UseRoleHistoryControllerOptions {
  globalHistory: GlobalHistoryController;
  collabBridge?: RoleCollabBridge;
  roleRef: MutableRefObject<RoleDocument>;
  setRoleDirect(nextRole: RoleDocument): void;
  replaceCollapsedGroupIds(ids?: readonly string[]): void;
  stableSelectedIds: string[];
  selectedIdsRef: MutableRefObject<string[]>;
  setSelectedLayerIds: Dispatch<SetStateAction<string[]>>;
  activeRoleTxRef: MutableRefObject<ActiveRoleTransaction | null>;
  restoreSelection(ids: string[]): void;
  cancelPendingRestore?(): void;
}
