import { lazy, memo, Suspense, useCallback } from 'react';
import { PART_TAB_I18N_KEYS } from '../../constants/tabs';
import { colorBlockToRole } from '../../data/colorBlocks';
import { useColorBlockPresets } from '../../hooks/useColorBlockPresets';
import { t, useLocale } from '../../i18n';
import { useOptionalShellUiState } from '../../store/editorStoresContext';
import type { PartOption } from '../../types/role';
import { ChoiceGrid } from '../ChoiceGrid';
import { ColorBlockGrid } from '../ColorBlockGrid';
import { ErrorBoundary } from '../ErrorBoundary';
import type { EditorApi, ShellState } from './types';

const ExtraPanel = lazy(() => import('../extra/ExtraPanel').then(({ ExtraPanel }) => ({ default: ExtraPanel })));

interface EditorSourcePanelProps {
  editor: EditorApi;
  shell?: ShellState;
  setStatus(message: string): void;
  onAddReferenceImage(file: File): Promise<void>;
}

export const EditorToolsPanel = memo(function EditorToolsPanel({ editor, shell: shellProp, setStatus, onAddReferenceImage }: EditorSourcePanelProps) {
  useLocale();
  const contextShell = useOptionalShellUiState();
  const shell = shellProp ?? contextShell;
  if (!shell) {
    throw new Error('EditorToolsPanel requires either a shell prop or EditorStoresProvider');
  }
  if (shell.topBarMode === 'extra') {
    return (
      <ErrorBoundary scope="panel">
        <Suspense
          fallback={
            <section className="choice-list extra-panel" aria-label={t('extra.title')}>
              <p className="extra-section" role="status">
                {t('extra.loading')}
              </p>
            </section>
          }
        >
          <ExtraPanel
            decoOptions={editor.visibleOptionsByTab.deco}
            role={editor.role}
            insertDraftSettings={editor.insertDraftSettings}
            brushFillActive={shell.brushFillActive}
            brushFillBrushSize={shell.brushFillBrushSize}
            brushFillMask={shell.brushFillMask}
            onBrushFillActiveChange={shell.setBrushFillActive}
            onBrushFillBrushSizeChange={shell.setBrushFillBrushSize}
            onBrushFillClear={shell.clearBrushFillMask}
            pinOutlineMode={shell.pinOutlineMode}
            pinOutlineDraft={shell.pinOutlineDraft}
            pinOutlineLastGroupId={shell.pinOutlineLastGroupId}
            onPinOutlineModeChange={shell.setPinOutlineMode}
            onPinOutlineDraftChange={shell.setPinOutlineDraft}
            onPinOutlineDeleteSelected={shell.deleteSelectedPin}
            onPinOutlineClear={shell.clearPinOutlineDraft}
            onPinOutlineLastGroupIdChange={shell.setPinOutlineLastGroupId}
            blackAreaFillMode={shell.blackAreaFillMode}
            blackAreaFillDraft={shell.blackAreaFillDraft}
            blackAreaFillLastGroupId={shell.blackAreaFillLastGroupId}
            onBlackAreaFillModeChange={shell.setBlackAreaFillMode}
            onBlackAreaFillDraftChange={shell.setBlackAreaFillDraft}
            onBlackAreaFillActiveZoneChange={shell.setBlackAreaFillActiveZone}
            onBlackAreaFillDeleteSelected={shell.deleteSelectedBlackAreaFillPin}
            onBlackAreaFillClearZone={shell.clearBlackAreaFillZone}
            onBlackAreaFillAddDumpZone={shell.addBlackAreaFillDumpZone}
            onBlackAreaFillSelectDumpZone={shell.selectBlackAreaFillDumpZone}
            onBlackAreaFillRemoveDumpZone={shell.removeBlackAreaFillDumpZone}
            onBlackAreaFillClearAll={shell.clearBlackAreaFillDraft}
            onBlackAreaFillLastGroupIdChange={shell.setBlackAreaFillLastGroupId}
            onBlackAreaFillPreviewChange={shell.setBlackAreaFillPreview}
            onInsert={editor.insertDecorationBatch}
            onReplaceGroupBatch={editor.replaceDecorationGroupBatch}
            onStatus={setStatus}
            onAddReferenceImage={onAddReferenceImage}
          />
        </Suspense>
      </ErrorBoundary>
    );
  }

  if (shell.topBarMode === 'colorBlock') {
    return <EditorColorBlockPanel camp={editor.role.camp} roleRef={editor.roleRef} onMerge={editor.mergeImportedRole} setStatus={setStatus} />;
  }

  return null;
});

export const EditorSourcePanel = memo(function EditorSourcePanel({
  selectedTab,
  options,
  choosePart,
  selectedOptionId,
  setStatus
}: Pick<EditorApi, 'selectedTab' | 'choosePart'> & {
  options: EditorApi['visibleOptionsByTab'][EditorApi['selectedTab']];
  selectedOptionId?: string;
  setStatus(message: string): void;
}) {
  useLocale();
  const handlePickOption = useCallback(
    (option: PartOption) => {
      choosePart(selectedTab, option);
      setStatus(
        selectedTab === 'deco'
          ? t('status.addedDeco', { label: option.label })
          : t('status.changedPart', { tab: t(PART_TAB_I18N_KEYS[selectedTab]), label: option.label })
      );
    },
    [choosePart, selectedTab, setStatus]
  );
  return <ChoiceGrid tab={selectedTab} options={options} selectedOptionId={selectedOptionId} onPick={handlePickOption} />;
});

const EditorColorBlockPanel = memo(function EditorColorBlockPanel({
  camp,
  roleRef,
  onMerge,
  setStatus
}: {
  camp: EditorApi['role']['camp'];
  roleRef: EditorApi['roleRef'];
  onMerge: EditorApi['mergeImportedRole'];
  setStatus(message: string): void;
}) {
  const { presets, loading, error } = useColorBlockPresets(camp, setStatus);
  const handlePick = useCallback(
    (preset: Parameters<typeof colorBlockToRole>[0]) => {
      onMerge(colorBlockToRole(preset, roleRef.current));
      setStatus(t('status.addedColorBlock', { label: preset.label }));
    },
    [onMerge, roleRef, setStatus]
  );
  return <ColorBlockGrid presets={presets} loading={loading} error={error} onPick={handlePick} />;
});
