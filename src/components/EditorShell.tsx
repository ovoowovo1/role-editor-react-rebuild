import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useCollabSession } from '../hooks/useCollabSession';
import { useGlobalHistory } from '../hooks/useGlobalHistory';
import { useLayerViewStateStore, useResolvedLayerViewState } from '../hooks/useLayerViewState';
import { useRoleEditor } from '../hooks/useRoleEditor';
import { type PngExportRequestOptions, useRoleFileActions } from '../hooks/useRoleFileActions';
import { useStableController } from '../hooks/useStableController';
import { t, toggleLocale, useLocale } from '../i18n';
import { useEditorStore } from '../store/editorStore';
import type { RoleCollabBridge } from '../types/collab';
import { CollabToolbar } from './collab/CollabToolbar';
import { ErrorBoundary } from './ErrorBoundary';
import { EditorSourcePanel, EditorToolsPanel } from './editor-shell/EditorSourcePanel';
import { EditorStagePanel } from './editor-shell/EditorStagePanel';
import { useEditorSessionController } from './editor-shell/useEditorSessionController';
import { useEditorShellShortcuts } from './editor-shell/useEditorShellShortcuts';
import { useEditorShellUiState } from './editor-shell/useEditorShellUiState';
import { useLayerStackController } from './editor-shell/useLayerStackController';
import { LayerList, type LayerListActions, type LayerListHandle } from './layers/LayerList';
import { TabBar } from './TabBar';
import { TopMenu } from './TopMenu';

const ShortcutHelpModal = lazy(() => import('./ShortcutHelpModal').then(({ ShortcutHelpModal }) => ({ default: ShortcutHelpModal })));
const WeaponAnimationModal = lazy(() => import('./WeaponAnimationModal').then(({ WeaponAnimationModal }) => ({ default: WeaponAnimationModal })));
const InsertSettingsDialog = lazy(() => import('./InsertSettingsDialog').then(({ InsertSettingsDialog }) => ({ default: InsertSettingsDialog })));
const CollabRoomDialog = lazy(() => import('./collab/CollabRoomDialog').then(({ CollabRoomDialog }) => ({ default: CollabRoomDialog })));
const ExportPngDialog = lazy(() => import('./ExportPngDialog').then(({ ExportPngDialog }) => ({ default: ExportPngDialog })));

const RecoveryDialog = lazy(() => import('./collab/RecoveryDialog'));

export function EditorShell() {
  const locale = useLocale();
  const history = useGlobalHistory();
  const collabBridgeRef = useRef<RoleCollabBridge | null>(null);
  const [collabBridge] = useState<RoleCollabBridge>(() => ({
    isActive: () => collabBridgeRef.current?.isActive() ?? false,
    commitPatch: (before, after, patch, txId) => collabBridgeRef.current?.commitPatch?.(before, after, patch, txId) ?? false,
    commitDiff: (before, after, txId) => collabBridgeRef.current?.commitDiff(before, after, txId) ?? false,
    previewTransform: (before, after) => collabBridgeRef.current?.previewTransform?.(before, after),
    finishTransformPreview: (commit, txId) => collabBridgeRef.current?.finishTransformPreview?.(commit, txId),
    committedTransformRole: () => collabBridgeRef.current?.committedTransformRole?.(),
    committedRole: () => collabBridgeRef.current?.committedRole?.(),
    replaceDocument: (role, txId) => {
      collabBridgeRef.current?.replaceDocument(role, txId);
    },
    undo: txId => collabBridgeRef.current?.undo(txId) ?? 'empty',
    redo: txId => collabBridgeRef.current?.redo(txId) ?? 'empty',
    syncHistoryState: (action, liveRoleCrdtTxIds) => {
      collabBridgeRef.current?.syncHistoryState?.(action, liveRoleCrdtTxIds);
    }
  }));
  const layerViewStore = useLayerViewStateStore(history);
  const editor = useRoleEditor({ history, collabBridge, layerViewState: layerViewStore.state });
  const status = useEditorStore(state => state.status);
  const setStatus = useEditorStore(state => state.setStatus);
  const collabDialogOpen = useEditorStore(state => state.collabDialogOpen);
  const setCollabDialogOpen = useEditorStore(state => state.setCollabDialogOpen);
  const recoveryOpen = useEditorStore(state => state.recoveryOpen);
  const setRecoveryOpen = useEditorStore(state => state.setRecoveryOpen);
  const openRecovery = () => setRecoveryOpen(true);
  const closeRecovery = () => setRecoveryOpen(false);
  const exportPngOpen = useEditorStore(state => state.exportPngOpen);
  const setExportPngOpen = useEditorStore(state => state.setExportPngOpen);
  const collab = useCollabSession({
    roleRef: editor.roleRef,
    setRoleDirect: editor.setRoleDirect,
    selectedIds: editor.selectedDecorationIds,
    clearHistory: history.clear,
    setStatus,
    bridgeRef: collabBridgeRef
  });
  const previousRoomIdRef = useRef<string | null>(collab.state.roomId);
  useEffect(() => {
    setRecoveryOpen(false);
  }, [collab.state.roomId, collab.state.status]);
  useEffect(() => {
    if (previousRoomIdRef.current !== collab.state.roomId) {
      previousRoomIdRef.current = collab.state.roomId;
      layerViewStore.resetViewState();
    }
  }, [collab.state.roomId, layerViewStore.resetViewState]);
  const shell = useEditorShellUiState(editor.selectedTab, editor.setSelectedTab, history);
  const session = useEditorSessionController({
    editor,
    shell,
    history,
    collabBridge,
    lockedReferenceImageIds: layerViewStore.state.lockedReferenceImageIds,
    onRestoreLayerView: layerViewStore.replaceViewState,
    onApplyLayerViewState: layerViewStore.applyHistoryState,
    onSuppressNextAutoSolo: layerViewStore.suppressNextAutoSolo,
    setStatus
  });
  const layerView = useResolvedLayerViewState(editor.role, session.reference.images, layerViewStore, editor.lockResolution);
  const {
    reference,
    clearSelection,
    selectRole,
    selectManyRole,
    selectGroup,
    selectReferenceImage,
    commitReferenceImageDrag,
    addReferenceImage,
    canUndo,
    canRedo,
    undo,
    redo
  } = session;
  const layerStack = useLayerStackController({
    editor,
    reference,
    lockedReferenceImageIds: layerView.activeLockedReferenceImageIds
  });
  const reorderLayer = layerStack.reorderLayer;
  const {
    exportingPng,
    handleImport,
    handleMerge,
    handleDownloadTwrole,
    handleExportJson,
    handleExportPng: exportRolePng
  } = useRoleFileActions({
    roleRef: editor.roleRef,
    committedRole: collabBridge.committedTransformRole,
    collapsedGroupIds: editor.collapsedGroupIds,
    layerViewState: layerViewStore.state,
    facingQuarterTurns: shell.facingQuarterTurns,
    bodyAnimationLabel: shell.bodyAnimationLabel,
    captureFileScope: collab.captureFileScope,
    importRole: session.importRole,
    mergeImportedRole: editor.mergeImportedRole,
    setStatus
  });

  const selectedOptionId =
    shell.topBarMode === 'colorBlock' || shell.topBarMode === 'extra'
      ? undefined
      : editor.selectedTab === 'deco'
        ? editor.selectedDecorations[0]?.assetId
        : editor.role.parts[editor.selectedTab as keyof typeof editor.role.parts];

  const layerListRef = useRef<LayerListHandle | null>(null);

  const shellHandlers = useStableController(
    {
      editor,
      shell,
      reference,
      layerView,
      layerViewStore,
      reorderLayer,
      selectRole,
      selectManyRole,
      selectGroup,
      selectReferenceImage,
      clearSelection,
      exportRolePng,
      setStatus,
      setExportPngOpen
    },
    get => ({
      scrollToSelectedLayer: () => {
        layerListRef.current?.scrollToSelected();
      },
      handleDeletePinShortcut: () => {
        const { shell: sh } = get();
        if (sh.blackAreaFillMode !== 'off') {
          if (sh.blackAreaFillActiveZoneDraft.pins.length === 0) return false;
          sh.deleteSelectedBlackAreaFillPin();
          return true;
        }
        if (sh.pinOutlineMode === 'off' || sh.pinOutlineDraft.pins.length === 0) return false;
        sh.deleteSelectedPin();
        return true;
      },
      openShortcuts: () => get().shell.setShortcutsOpen(true),
      closeShortcuts: () => get().shell.setShortcutsOpen(false),
      openInsertSettings: () => get().shell.setInsertSettingsOpen(true),
      closeInsertSettings: () => get().shell.setInsertSettingsOpen(false),
      closeWeaponAnimation: () => get().shell.setWeaponAnimationOpen(false),
      handleWeaponAnimationChange: (label: string) => {
        const { shell: sh, setStatus: setSt } = get();
        sh.setBodyAnimationLabel(label);
        sh.setBodyAnimationRestartKey(key => key + 1);
        sh.setBodyAnimationPlaying(true);
        setSt(t('status.previewWeapon', { label }));
      },
      handleExportPng: async (options: PngExportRequestOptions) => {
        const { exportRolePng: exp, setExportPngOpen: setOpen } = get();
        await exp(options, () => setOpen(false));
      },
      layerViewActions: {
        toggleSoloLayer: (id: string) => get().layerViewStore.toggleSoloLayer(id),
        toggleSoloGroup: (id: string) => get().layerViewStore.toggleSoloGroup(id),
        clearAllSolo: () => get().layerViewStore.clearAllSolo(),
        toggleLockLayer: (id: string) => get().layerViewStore.toggleLockLayer(id),
        toggleLockGroup: (id: string) => get().layerViewStore.toggleLockGroup(id),
        toggleLockReferenceImage: (id: string) => get().layerViewStore.toggleLockReferenceImage(id),
        unlockAllLayers: () => get().layerViewStore.unlockAllLayers()
      },
      layerListActions: {
        onSelect: (id, additive) => get().selectRole(id, additive),
        onSelectMany: ids => get().selectManyRole(ids),
        onSelectGroup: (groupId, additive) => get().selectGroup(groupId, additive),
        onGroupSelected: () => {
          if (get().editor.groupSelected()) get().setStatus(t('status.createdGroup'));
        },
        onToggleGroupCollapsed: groupId => get().editor.toggleGroupCollapsed(groupId),
        onToggleGroupVisibility: groupId => get().editor.toggleGroupVisibility(groupId),
        onRenameGroup: (groupId, name) => {
          if (get().editor.renameGroup(groupId, name)) get().setStatus(t('status.renamedGroup', { name: name.trim() }));
        },
        onUngroup: groupId => {
          if (get().editor.ungroup(groupId)) get().setStatus(t('status.ungrouped'));
        },
        onReorder: (activeId, overId, opts) => get().reorderLayer(activeId, overId, opts),
        onToggleVisibility: id => get().editor.toggleDecorationVisibility(id),
        onDelete: id => get().editor.deleteDecoration(id),
        onSelectReferenceImage: id => get().selectReferenceImage(id),
        onToggleReferenceImageVisibility: id => get().reference.toggleImageVisibility(id),
        onDeleteReferenceImage: id => {
          const { layerView: lv, reference: ref } = get();
          if (lv.activeLockedReferenceImageIds.has(id)) return;
          ref.removeImage(id);
        },
        onClearSelection: () => get().clearSelection()
      } satisfies LayerListActions
    })
  );

  const {
    scrollToSelectedLayer,
    handleDeletePinShortcut,
    openShortcuts,
    closeShortcuts,
    openInsertSettings,
    closeInsertSettings,
    closeWeaponAnimation,
    handleWeaponAnimationChange,
    handleExportPng,
    layerViewActions,
    layerListActions
  } = shellHandlers;

  const canDeletePin =
    (shell.blackAreaFillMode !== 'off' && shell.blackAreaFillActiveZoneDraft.pins.length > 0) ||
    (shell.pinOutlineMode !== 'off' && shell.pinOutlineDraft.pins.length > 0);

  useEditorShellShortcuts(
    editor,
    setStatus,
    reference,
    undo,
    redo,
    scrollToSelectedLayer,
    handleDeletePinShortcut,
    layerView.activeLockedReferenceImageIds,
    canDeletePin
  );

  const openCollabDialog = () => setCollabDialogOpen(true);
  const closeCollabDialog = () => setCollabDialogOpen(false);
  const openExportPng = () => setExportPngOpen(true);
  const closeExportPng = () => {
    if (!exportingPng) setExportPngOpen(false);
  };
  const handleToggleLocale = () => {
    const prevReady = t('status.ready');
    toggleLocale();
    setStatus(current => (current === prevReady ? t('status.ready') : current));
  };
  const isCollabDialogVisible = collabDialogOpen || collab.state.status === 'auth-required';
  const collabSlot = (
    <CollabToolbar
      state={collab.state}
      remotePeers={collab.remotePeers}
      onOpenDialog={openCollabDialog}
      onRecovery={openRecovery}
      onCopyLink={collab.copyShareLink}
      onLeaveRoom={collab.leaveRoom}
      onUpdateProfile={collab.updateProfile}
    />
  );

  return (
    <div className="role-editor-page" data-locale={locale}>
      <div className="editor-window">
        <TopMenu
          camp={editor.role.camp}
          gender={editor.role.gender}
          canUndo={canUndo}
          canRedo={canRedo}
          status={status}
          onImport={handleImport}
          onMerge={handleMerge}
          onDownloadTwrole={handleDownloadTwrole}
          onExportJson={handleExportJson}
          onOpenExportPng={openExportPng}
          onToggleLocale={handleToggleLocale}
          onUndo={undo}
          onRedo={redo}
          onCampChange={editor.changeCamp}
          onGenderChange={editor.changeGender}
          onOpenShortcuts={openShortcuts}
          onOpenInsertSettings={openInsertSettings}
          collabSlot={collabSlot}
        />
        <TabBar value={shell.topBarMode} onChange={shell.handleTopBarChange} />

        <main className="bottom-body">
          {shell.topBarMode === 'colorBlock' || shell.topBarMode === 'extra' ? (
            <EditorToolsPanel editor={editor} shell={shell} setStatus={setStatus} onAddReferenceImage={addReferenceImage} />
          ) : (
            <EditorSourcePanel
              selectedTab={editor.selectedTab}
              options={editor.visibleOptionsByTab[editor.selectedTab]}
              choosePart={editor.choosePart}
              selectedOptionId={selectedOptionId}
              setStatus={setStatus}
            />
          )}

          <EditorStagePanel
            editor={editor}
            shell={shell}
            reference={reference}
            layerView={layerView}
            onClearSelection={clearSelection}
            onCommitReferenceImageDrag={commitReferenceImageDrag}
            motion={collab.motion}
            remotePeers={collab.remotePeers}
            onCollabDragPreview={collab.state.status === 'connected' ? collab.updateDragPreview : undefined}
            onCollabCursorMove={collab.updateCursor}
          />

          <LayerList
            ref={layerListRef}
            decorations={layerStack.stableDecorations}
            selectedIds={editor.selectedDecorationIds}
            referenceImages={reference.images}
            selectedReferenceImageId={reference.selectedId}
            layerOrder={reference.layerOrder}
            remotePeersByLayerId={collab.remotePeersByLayerId}
            canGroupSelected={editor.canGroupSelected}
            layerView={layerView}
            layerViewActions={layerViewActions}
            actions={layerListActions}
          />
        </main>

        <ErrorBoundary scope="modal">
          <Suspense fallback={null}>
            {recoveryOpen && collab.state.roomId && collab.state.status === 'connected' && (
              <RecoveryDialog
                room={collab.state.transportMode + ':' + collab.state.roomId}
                role={editor.role}
                roleRef={editor.roleRef}
                lockedLayerIds={editor.lockedLayerIds}
                lockedGroupIds={editor.lockedGroupIds}
                canEdit={collab.canRecover}
                commit={editor.commitRecovery}
                onClose={closeRecovery}
              />
            )}
            {shell.shortcutsOpen ? <ShortcutHelpModal open={shell.shortcutsOpen} onClose={closeShortcuts} /> : null}
            {shell.weaponAnimationOpen ? (
              <WeaponAnimationModal
                open={shell.weaponAnimationOpen}
                value={shell.bodyAnimationLabel}
                onChange={handleWeaponAnimationChange}
                onClose={closeWeaponAnimation}
              />
            ) : null}
            {shell.insertSettingsOpen ? (
              <InsertSettingsDialog
                open={shell.insertSettingsOpen}
                settings={editor.insertDraftSettings}
                onChange={editor.setInsertDraftSettings}
                onClose={closeInsertSettings}
              />
            ) : null}
            {exportPngOpen ? (
              <ExportPngDialog
                open={exportPngOpen}
                exporting={exportingPng}
                isSoloActive={layerView.isSoloActive}
                onExport={handleExportPng}
                onClose={closeExportPng}
              />
            ) : null}
            {isCollabDialogVisible ? (
              <CollabRoomDialog
                open={isCollabDialogVisible}
                departureNotice={collab.departureNotice}
                state={collab.state}
                onClose={closeCollabDialog}
                onCreateRoom={collab.createRoom}
                onJoinRoom={collab.joinRoom}
                onSubmitPassword={collab.submitPassword}
                onUpdateProfile={collab.updateProfile}
                onCopyLink={collab.copyShareLink}
                onLeaveRoom={collab.leaveRoom}
              />
            ) : null}
          </Suspense>
        </ErrorBoundary>

        {collab.departureNotice && !isCollabDialogVisible ? (
          <div className="collab-departure" role="status" data-testid="collab-departure">
            {collab.departureNotice}
          </div>
        ) : null}

        <footer className="editor-footer">
          <span>
            {t('footer.officialEditor')}{' '}
            <a href="https://twrolecgeditor.gamelet.online/" target="_blank" rel="noreferrer" className="editor-footer-link">
              https://twrolecgeditor.gamelet.online/
            </a>
          </span>
        </footer>
      </div>
    </div>
  );
}
