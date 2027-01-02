import { useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { createLazyCollabBridge } from '../hooks/useCollabHistoryBridge';
import { useCollabSession } from '../hooks/useCollabSession';
import { useGlobalHistory } from '../hooks/useGlobalHistory';
import { useLayerViewStateStore, useResolvedLayerViewState } from '../hooks/useLayerViewState';
import { useRoleEditor } from '../hooks/useRoleEditor';
import { type PngExportRequestOptions, useRoleFileActions } from '../hooks/useRoleFileActions';
import { useStableController } from '../hooks/useStableController';
import { t, toggleLocale, useLocale } from '../i18n';
import { useEditorStore } from '../store/editorStore';
import { EditorStoresProvider } from '../store/editorStoresContext';
import type { RoleCollabBridge } from '../types/collab';
import { CollabToolbar } from './collab/CollabToolbar';
import { EditorModals } from './editor-shell/EditorModals';
import { EditorSourcePanel, EditorToolsPanel } from './editor-shell/EditorSourcePanel';
import { EditorStagePanel } from './editor-shell/EditorStagePanel';
import { useEditorSessionController } from './editor-shell/useEditorSessionController';
import { useEditorShellShortcuts } from './editor-shell/useEditorShellShortcuts';
import { useShellUiStore } from './editor-shell/useEditorShellUiState';
import { useLayerStackController } from './editor-shell/useLayerStackController';
import { LayerList, type LayerListActions, type LayerListHandle } from './layers/LayerList';
import { TabBar } from './TabBar';
import { TopMenu } from './TopMenu';

export function EditorShell() {
  const locale = useLocale();
  const history = useGlobalHistory();
  const collabBridgeRef = useRef<RoleCollabBridge | null>(null);
  const [collabBridge] = useState<RoleCollabBridge>(() => createLazyCollabBridge(collabBridgeRef));
  const layerViewStore = useLayerViewStateStore(history);
  const editor = useRoleEditor({ history, collabBridge, layerViewState: layerViewStore.state });
  const status = useEditorStore(state => state.status);
  const setStatus = useEditorStore(state => state.setStatus);
  const shellUiStore = useShellUiStore(editor.selectedTab, editor.setSelectedTab, history);
  const topBarMode = useStore(shellUiStore, state => state.topBarMode);
  const facingQuarterTurns = useStore(shellUiStore, state => state.facingQuarterTurns);
  const bodyAnimationLabel = useStore(shellUiStore, state => state.bodyAnimationLabel);
  const collabDialogOpen = useStore(shellUiStore, state => state.collabDialogOpen);
  const canDeletePin = useStore(
    shellUiStore,
    state =>
      (state.blackAreaFillMode !== 'off' && state.blackAreaFillActiveZoneDraft.pins.length > 0) ||
      (state.pinOutlineMode !== 'off' && state.pinOutlineDraft.pins.length > 0)
  );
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
    void [collab.state.roomId, collab.state.status];
    shellUiStore.getState().setRecoveryOpen(false);
  }, [collab.state.roomId, collab.state.status, shellUiStore]);
  useEffect(() => {
    if (previousRoomIdRef.current !== collab.state.roomId) {
      previousRoomIdRef.current = collab.state.roomId;
      layerViewStore.resetViewState();
    }
  }, [collab.state.roomId, layerViewStore.resetViewState]);
  const session = useEditorSessionController({
    editor,
    shell: shellUiStore.getState(),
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
    facingQuarterTurns,
    bodyAnimationLabel,
    captureFileScope: collab.captureFileScope,
    importRole: session.importRole,
    mergeImportedRole: editor.mergeImportedRole,
    setStatus
  });

  const selectedOptionId =
    topBarMode === 'colorBlock' || topBarMode === 'extra'
      ? undefined
      : editor.selectedTab === 'deco'
        ? editor.selectedDecorations[0]?.assetId
        : editor.role.parts[editor.selectedTab as keyof typeof editor.role.parts];

  const layerListRef = useRef<LayerListHandle | null>(null);

  const shellHandlers = useStableController(
    {
      editor,
      shellUiStore,
      reference,
      layerView,
      reorderLayer,
      selectRole,
      selectManyRole,
      selectGroup,
      selectReferenceImage,
      clearSelection,
      exportRolePng,
      setStatus
    },
    get => ({
      scrollToSelectedLayer: () => {
        layerListRef.current?.scrollToSelected();
      },
      handleDeletePinShortcut: () => {
        const sh = get().shellUiStore.getState();
        if (sh.blackAreaFillMode !== 'off') {
          if (sh.blackAreaFillActiveZoneDraft.pins.length === 0) return false;
          sh.deleteSelectedBlackAreaFillPin();
          return true;
        }
        if (sh.pinOutlineMode === 'off' || sh.pinOutlineDraft.pins.length === 0) return false;
        sh.deleteSelectedPin();
        return true;
      },
      openShortcuts: () => get().shellUiStore.getState().setShortcutsOpen(true),
      openInsertSettings: () => get().shellUiStore.getState().setInsertSettingsOpen(true),
      openCollabDialog: () => get().shellUiStore.getState().setCollabDialogOpen(true),
      openRecovery: () => get().shellUiStore.getState().setRecoveryOpen(true),
      openExportPng: () => get().shellUiStore.getState().setExportPngOpen(true),
      handleToggleLocale: () => {
        const prevReady = t('status.ready');
        toggleLocale();
        get().setStatus(current => (current === prevReady ? t('status.ready') : current));
      },
      handleTopBarChange: (mode: Parameters<ReturnType<typeof shellUiStore.getState>['handleTopBarChange']>[0]) => {
        get().shellUiStore.getState().handleTopBarChange(mode);
      },
      handleWeaponAnimationChange: (label: string) => {
        const { shellUiStore: store, setStatus: setSt } = get();
        const sh = store.getState();
        sh.setBodyAnimationLabel(label);
        sh.setBodyAnimationRestartKey(key => key + 1);
        sh.setBodyAnimationPlaying(true);
        setSt(t('status.previewWeapon', { label }));
      },
      handleExportPng: async (options: PngExportRequestOptions) => {
        const { exportRolePng: exp, shellUiStore: store } = get();
        await exp(options, () => store.getState().setExportPngOpen(false));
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
    openInsertSettings,
    openCollabDialog,
    openRecovery,
    openExportPng,
    handleToggleLocale,
    handleTopBarChange,
    handleWeaponAnimationChange,
    handleExportPng,
    layerListActions
  } = shellHandlers;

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
    <EditorStoresProvider shellUiStore={shellUiStore}>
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
          <TabBar value={topBarMode} onChange={handleTopBarChange} />

          <main className="bottom-body">
            {topBarMode === 'colorBlock' || topBarMode === 'extra' ? (
              <EditorToolsPanel editor={editor} setStatus={setStatus} onAddReferenceImage={addReferenceImage} />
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
              layerViewActions={layerViewStore.actions}
              actions={layerListActions}
            />
          </main>

          <EditorModals
            editor={editor}
            exportingPng={exportingPng}
            isSoloActive={layerView.isSoloActive}
            collabState={collab.state}
            departureNotice={collab.departureNotice}
            canRecover={collab.canRecover}
            onWeaponAnimationChange={handleWeaponAnimationChange}
            onExportPng={handleExportPng}
            onCreateRoom={collab.createRoom}
            onJoinRoom={collab.joinRoom}
            onSubmitPassword={collab.submitPassword}
            onUpdateProfile={collab.updateProfile}
            onCopyLink={collab.copyShareLink}
            onLeaveRoom={collab.leaveRoom}
          />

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
    </EditorStoresProvider>
  );
}
