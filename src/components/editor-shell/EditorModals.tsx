import { lazy, Suspense } from 'react';
import type { PngExportRequestOptions } from '../../hooks/useRoleFileActions';
import { useShellUiSelector, useShellUiStoreApi } from '../../store/editorStoresContext';
import type { CollabPeerProfile, CollabRoomState, CreateRoomOptions, JoinRoomOptions } from '../../types/collab';
import type { RoleDocument } from '../../types/role';
import { ErrorBoundary } from '../ErrorBoundary';
import type { EditorApi } from './types';

const ShortcutHelpModal = lazy(() => import('../ShortcutHelpModal').then(({ ShortcutHelpModal }) => ({ default: ShortcutHelpModal })));
const WeaponAnimationModal = lazy(() => import('../WeaponAnimationModal').then(({ WeaponAnimationModal }) => ({ default: WeaponAnimationModal })));
const InsertSettingsDialog = lazy(() => import('../InsertSettingsDialog').then(({ InsertSettingsDialog }) => ({ default: InsertSettingsDialog })));
const CollabRoomDialog = lazy(() => import('../collab/CollabRoomDialog').then(({ CollabRoomDialog }) => ({ default: CollabRoomDialog })));
const ExportPngDialog = lazy(() => import('../ExportPngDialog').then(({ ExportPngDialog }) => ({ default: ExportPngDialog })));
const RecoveryDialog = lazy(() => import('../collab/RecoveryDialog'));

export interface EditorModalsProps {
  editor: Pick<EditorApi, 'role' | 'roleRef' | 'lockedLayerIds' | 'lockedGroupIds' | 'commitRecovery' | 'insertDraftSettings' | 'setInsertDraftSettings'>;
  exportingPng: boolean;
  isSoloActive: boolean;
  collabState: CollabRoomState;
  departureNotice: string;
  canRecover(): boolean;
  onWeaponAnimationChange(label: string): void;
  onExportPng(options: PngExportRequestOptions): void;
  onCreateRoom(options: CreateRoomOptions): Promise<string | null>;
  onJoinRoom(options: JoinRoomOptions): Promise<void>;
  onSubmitPassword(password: string): Promise<boolean>;
  onUpdateProfile(profile: Partial<CollabPeerProfile>): void;
  onCopyLink(): void;
  onLeaveRoom(): void;
}

export function EditorModals({
  editor,
  exportingPng,
  isSoloActive,
  collabState,
  departureNotice,
  canRecover,
  onWeaponAnimationChange,
  onExportPng,
  onCreateRoom,
  onJoinRoom,
  onSubmitPassword,
  onUpdateProfile,
  onCopyLink,
  onLeaveRoom
}: EditorModalsProps) {
  const shellUiStore = useShellUiStoreApi();
  const shortcutsOpen = useShellUiSelector(state => state.shortcutsOpen);
  const weaponAnimationOpen = useShellUiSelector(state => state.weaponAnimationOpen);
  const bodyAnimationLabel = useShellUiSelector(state => state.bodyAnimationLabel);
  const insertSettingsOpen = useShellUiSelector(state => state.insertSettingsOpen);
  const recoveryOpen = useShellUiSelector(state => state.recoveryOpen);
  const exportPngOpen = useShellUiSelector(state => state.exportPngOpen);
  const collabDialogOpen = useShellUiSelector(state => state.collabDialogOpen);

  const isCollabDialogVisible = collabDialogOpen || collabState.status === 'auth-required';
  const closeRecovery = () => shellUiStore.getState().setRecoveryOpen(false);
  const closeShortcuts = () => shellUiStore.getState().setShortcutsOpen(false);
  const closeWeaponAnimation = () => shellUiStore.getState().setWeaponAnimationOpen(false);
  const closeInsertSettings = () => shellUiStore.getState().setInsertSettingsOpen(false);
  const closeExportPng = () => {
    if (!exportingPng) shellUiStore.getState().setExportPngOpen(false);
  };
  const closeCollabDialog = () => shellUiStore.getState().setCollabDialogOpen(false);

  return (
    <ErrorBoundary scope="modal">
      <Suspense fallback={null}>
        {recoveryOpen && collabState.roomId && collabState.status === 'connected' && (
          <RecoveryDialog
            room={`${collabState.transportMode}:${collabState.roomId}`}
            role={editor.role}
            roleRef={editor.roleRef}
            lockedLayerIds={editor.lockedLayerIds}
            lockedGroupIds={editor.lockedGroupIds}
            canEdit={canRecover}
            commit={editor.commitRecovery as (role: RoleDocument) => void}
            onClose={closeRecovery}
          />
        )}
        {shortcutsOpen ? <ShortcutHelpModal open={shortcutsOpen} onClose={closeShortcuts} /> : null}
        {weaponAnimationOpen ? (
          <WeaponAnimationModal open={weaponAnimationOpen} value={bodyAnimationLabel} onChange={onWeaponAnimationChange} onClose={closeWeaponAnimation} />
        ) : null}
        {insertSettingsOpen ? (
          <InsertSettingsDialog
            open={insertSettingsOpen}
            settings={editor.insertDraftSettings}
            onChange={editor.setInsertDraftSettings}
            onClose={closeInsertSettings}
          />
        ) : null}
        {exportPngOpen ? (
          <ExportPngDialog open={exportPngOpen} exporting={exportingPng} isSoloActive={isSoloActive} onExport={onExportPng} onClose={closeExportPng} />
        ) : null}
        {isCollabDialogVisible ? (
          <CollabRoomDialog
            open={isCollabDialogVisible}
            departureNotice={departureNotice}
            state={collabState}
            onClose={closeCollabDialog}
            onCreateRoom={onCreateRoom}
            onJoinRoom={onJoinRoom}
            onSubmitPassword={onSubmitPassword}
            onUpdateProfile={onUpdateProfile}
            onCopyLink={onCopyLink}
            onLeaveRoom={onLeaveRoom}
          />
        ) : null}
      </Suspense>
    </ErrorBoundary>
  );
}
