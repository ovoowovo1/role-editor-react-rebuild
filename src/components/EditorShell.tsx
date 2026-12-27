import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t, toggleLocale, useLocale } from '../i18n';
import { downloadBlob } from '../lib/math';
import type { PngExportBackground, PngExportMode, PngExportScale } from '../lib/stage/pngExportMath';
import { LayerList, type LayerListHandle } from './layers/LayerList';
import { TabBar } from './TabBar';
import { TopMenu } from './TopMenu';
import { useGlobalHistory } from '../hooks/useGlobalHistory';
import { useLayerViewStateStore, useResolvedLayerViewState } from '../hooks/useLayerViewState';
import { useCollabSession } from '../hooks/useCollabSession';
import { useRoleEditor } from '../hooks/useRoleEditor';
import { useRoleFileActions } from '../hooks/useRoleFileActions';
import type { RoleCollabBridge } from '../types/collab';
import { CollabToolbar } from './collab/CollabToolbar';
import { EditorSourcePanel, EditorToolsPanel } from './editor-shell/EditorSourcePanel';
import { EditorStagePanel } from './editor-shell/EditorStagePanel';
import { useEditorShellShortcuts } from './editor-shell/useEditorShellShortcuts';
import { useEditorShellUiState } from './editor-shell/useEditorShellUiState';
import { useEditorSessionController } from './editor-shell/useEditorSessionController';
import { useLayerStackController } from './editor-shell/useLayerStackController';

const ShortcutHelpModal = lazy(() =>
  import('./ShortcutHelpModal').then(({ ShortcutHelpModal }) => ({ default: ShortcutHelpModal }))
);
const WeaponAnimationModal = lazy(() =>
  import('./WeaponAnimationModal').then(({ WeaponAnimationModal }) => ({ default: WeaponAnimationModal }))
);
const InsertSettingsDialog = lazy(() =>
  import('./InsertSettingsDialog').then(({ InsertSettingsDialog }) => ({ default: InsertSettingsDialog }))
);
const CollabRoomDialog = lazy(() =>
  import('./collab/CollabRoomDialog').then(({ CollabRoomDialog }) => ({ default: CollabRoomDialog }))
);
const ExportPngDialog = lazy(() =>
  import('./ExportPngDialog').then(({ ExportPngDialog }) => ({ default: ExportPngDialog }))
);

const RecoveryDialog = lazy(() => import('./collab/RecoveryDialog'));

export function EditorShell() {
  const locale = useLocale();
  const history = useGlobalHistory();
  const collabBridgeRef = useRef<RoleCollabBridge | null>(null);
  const collabBridge = useMemo<RoleCollabBridge>(() => ({
    isActive: () => collabBridgeRef.current?.isActive() ?? false,
    commitPatch: (before, after, patch, txId) =>
      collabBridgeRef.current?.commitPatch?.(before, after, patch, txId) ?? false,
    commitDiff: (before, after, txId) => collabBridgeRef.current?.commitDiff(before, after, txId) ?? false,
    previewTransform: (before, after) => collabBridgeRef.current?.previewTransform?.(before, after),
    finishTransformPreview: (commit, txId) => collabBridgeRef.current?.finishTransformPreview?.(commit, txId),
    committedTransformRole: () => collabBridgeRef.current?.committedTransformRole?.(),
    committedRole: () => collabBridgeRef.current?.committedRole?.(),
    replaceDocument: (role, txId) => {
      collabBridgeRef.current?.replaceDocument(role, txId);
    },
    undo: (txId) => collabBridgeRef.current?.undo(txId) ?? 'empty',
    redo: (txId) => collabBridgeRef.current?.redo(txId) ?? 'empty',
    syncHistoryState: (action, liveRoleCrdtTxIds) => {
      collabBridgeRef.current?.syncHistoryState?.(action, liveRoleCrdtTxIds);
    }
  }), []);
  const layerViewStore = useLayerViewStateStore(history);
  const editor = useRoleEditor({ history, collabBridge, layerViewState: layerViewStore.state });
  const [status, setStatus] = useState(t('status.ready'));
  const [collabDialogOpen, setCollabDialogOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const openRecovery = useCallback(() => setRecoveryOpen(true), []);
  const closeRecovery = useCallback(() => setRecoveryOpen(false), []);
  const [exportPngOpen, setExportPngOpen] = useState(false);
  const [exportingPng, setExportingPng] = useState(false);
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
  const layerView = useResolvedLayerViewState(editor.role, session.reference.images, layerViewStore);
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
    handleImport,
    handleMerge,
    handleDownloadTwrole,
    handleExportJson
  } = useRoleFileActions({
    roleRef: editor.roleRef,
    committedRole: collabBridge.committedTransformRole,
    collapsedGroupIds: editor.collapsedGroupIds,
    layerViewState: layerViewStore.state,
    captureFileScope: collab.captureFileScope,
    importRole: session.importRole,
    mergeImportedRole: editor.mergeImportedRole,
    setStatus
  });

  const selectedOptionId = useMemo(() => {
    if (shell.topBarMode === 'colorBlock' || shell.topBarMode === 'extra') return undefined;
    if (editor.selectedTab === 'deco') return editor.selectedDecorations[0]?.assetId;
    return editor.role.parts[editor.selectedTab as keyof typeof editor.role.parts];
  }, [editor.role.parts, editor.selectedDecorations, editor.selectedTab, shell.topBarMode]);

  const layerListRef = useRef<LayerListHandle | null>(null);
  const scrollToSelectedLayer = useCallback(() => {
    layerListRef.current?.scrollToSelected();
  }, []);

  const handleDeletePinShortcut = useCallback(() => {
    if (shell.blackAreaFillMode !== 'off') {
      if (shell.blackAreaFillActiveZoneDraft.pins.length === 0) return false;
      shell.deleteSelectedBlackAreaFillPin();
      return true;
    }
    if (shell.pinOutlineMode === 'off' || shell.pinOutlineDraft.pins.length === 0) return false;
    shell.deleteSelectedPin();
    return true;
  }, [
    shell.blackAreaFillActiveZoneDraft.pins.length,
    shell.blackAreaFillMode,
    shell.deleteSelectedBlackAreaFillPin,
    shell.deleteSelectedPin,
    shell.pinOutlineDraft.pins.length,
    shell.pinOutlineMode
  ]);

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

  const openShortcuts = useCallback(() => shell.setShortcutsOpen(true), [shell.setShortcutsOpen]);
  const closeShortcuts = useCallback(() => shell.setShortcutsOpen(false), [shell.setShortcutsOpen]);
  const openInsertSettings = useCallback(() => shell.setInsertSettingsOpen(true), [shell.setInsertSettingsOpen]);
  const closeInsertSettings = useCallback(() => shell.setInsertSettingsOpen(false), [shell.setInsertSettingsOpen]);
  const closeWeaponAnimation = useCallback(() => shell.setWeaponAnimationOpen(false), [shell.setWeaponAnimationOpen]);
  const handleWeaponAnimationChange = useCallback(
    (label: string) => {
      shell.setBodyAnimationLabel(label);
      shell.setBodyAnimationRestartKey((key) => key + 1);
      shell.setBodyAnimationPlaying(true);
      setStatus(t('status.previewWeapon', { label }));
    },
    [shell.setBodyAnimationLabel, shell.setBodyAnimationPlaying, shell.setBodyAnimationRestartKey]
  );
  const handleGroupSelected = useCallback(() => {
    if (editor.groupSelected()) {
      setStatus(t('status.createdGroup'));
    }
  }, [editor.groupSelected]);
  const handleRenameGroup = useCallback(
    (groupId: string, name: string) => {
      if (editor.renameGroup(groupId, name)) {
        setStatus(t('status.renamedGroup', { name: name.trim() }));
      }
    },
    [editor.renameGroup]
  );
  const handleUngroup = useCallback(
    (groupId: string) => {
      if (editor.ungroup(groupId)) {
        setStatus(t('status.ungrouped'));
      }
    },
    [editor.ungroup]
  );
  const handleDeleteReferenceImage = useCallback(
    (id: string) => {
      if (layerView.activeLockedReferenceImageIds.has(id)) return;
      reference.removeImage(id);
    },
    [layerView.activeLockedReferenceImageIds, reference.removeImage]
  );

  const layerViewActions = useMemo(() => ({
    toggleSoloLayer: layerViewStore.toggleSoloLayer,
    toggleSoloGroup: layerViewStore.toggleSoloGroup,
    clearAllSolo: layerViewStore.clearAllSolo,
    toggleLockLayer: layerViewStore.toggleLockLayer,
    toggleLockGroup: layerViewStore.toggleLockGroup,
    toggleLockReferenceImage: layerViewStore.toggleLockReferenceImage,
    unlockAllLayers: layerViewStore.unlockAllLayers
  }), [
    layerViewStore.clearAllSolo,
    layerViewStore.toggleLockGroup,
    layerViewStore.toggleLockLayer,
    layerViewStore.toggleLockReferenceImage,
    layerViewStore.toggleSoloGroup,
    layerViewStore.toggleSoloLayer,
    layerViewStore.unlockAllLayers
  ]);

  const openCollabDialog = useCallback(() => setCollabDialogOpen(true), []);
  const closeCollabDialog = useCallback(() => setCollabDialogOpen(false), []);
  const openExportPng = useCallback(() => setExportPngOpen(true), []);
  const closeExportPng = useCallback(() => {
    if (!exportingPng) setExportPngOpen(false);
  }, [exportingPng]);
  const handleToggleLocale = useCallback(() => {
    const prevReady = t('status.ready');
    toggleLocale();
    setStatus((current) => (current === prevReady ? t('status.ready') : current));
  }, []);
  const handleExportPng = useCallback(
    async (options: {
      mode: PngExportMode;
      scale: PngExportScale;
      background: PngExportBackground;
      trimTransparent: boolean;
    }) => {
      setExportingPng(true);
      try {
        const exportRole = collabBridge.committedTransformRole?.() ?? editor.roleRef.current;
        const { buildPngExportFilename, renderRolePngBlob } = await import('../lib/stage/rolePngExport');
        const filename = buildPngExportFilename(options.mode, options.scale);
        const blob = await renderRolePngBlob(exportRole, {
          ...options,
          facingQuarterTurns: shell.facingQuarterTurns,
          bodyAnimationLabel: shell.bodyAnimationLabel
        });
        downloadBlob(blob, filename);
        setStatus(t('status.exportedPng', { name: filename }));
        setExportPngOpen(false);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setStatus(t('status.exportPngFailed', { message }));
      } finally {
        setExportingPng(false);
      }
    },
    [collabBridge, editor.roleRef, shell.bodyAnimationLabel, shell.facingQuarterTurns]
  );
  const isCollabDialogVisible = collabDialogOpen || collab.state.status === 'auth-required';
  const collabSlot = useMemo(
    () => (
      <CollabToolbar
        state={collab.state}
        remotePeers={collab.remotePeers}
        onOpenDialog={openCollabDialog}
        onRecovery={openRecovery}
        onCopyLink={collab.copyShareLink}
        onLeaveRoom={collab.leaveRoom}
        onUpdateProfile={collab.updateProfile}
      />
    ),
    [collab.copyShareLink, collab.leaveRoom, collab.remotePeers, collab.state, collab.updateProfile, openCollabDialog, openRecovery]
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
            headLayer={editor.role.headLayer}
            roleLayerOrder={editor.role.layerOrder}
            headOptionId={editor.role.parts.head}
            groups={editor.groups}
            collapsedGroupIds={editor.collapsedGroupIds}
            selectedIds={editor.selectedDecorationIds}
            referenceImages={reference.images}
            selectedReferenceImageId={reference.selectedId}
            layerOrder={reference.layerOrder}
            remotePeersByLayerId={collab.remotePeersByLayerId}
            canGroupSelected={editor.canGroupSelected}
            layerView={layerView}
            layerViewActions={layerViewActions}
            onSelect={selectRole}
            onSelectMany={selectManyRole}
            onSelectGroup={selectGroup}
            onGroupSelected={handleGroupSelected}
            onToggleGroupCollapsed={editor.toggleGroupCollapsed}
            onToggleGroupVisibility={editor.toggleGroupVisibility}
            onRenameGroup={handleRenameGroup}
            onUngroup={handleUngroup}
            onReorder={reorderLayer}
            onToggleVisibility={editor.toggleDecorationVisibility}
            onDelete={editor.deleteDecoration}
            onSelectReferenceImage={selectReferenceImage}
            onToggleReferenceImageVisibility={reference.toggleImageVisibility}
            onDeleteReferenceImage={handleDeleteReferenceImage}
            onClearSelection={clearSelection}
          />
        </main>

        <Suspense fallback={null}>
          {recoveryOpen && collab.state.roomId && collab.state.status === 'connected' && (
            <RecoveryDialog room={collab.state.transportMode + ':' + collab.state.roomId}
              role={editor.role} roleRef={editor.roleRef} lockedLayerIds={editor.lockedLayerIds}
              lockedGroupIds={editor.lockedGroupIds} canEdit={collab.canRecover}
              commit={editor.commitRecovery} onClose={closeRecovery} />
          )}
          {shell.shortcutsOpen ? (
            <ShortcutHelpModal open={shell.shortcutsOpen} onClose={closeShortcuts} />
          ) : null}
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
