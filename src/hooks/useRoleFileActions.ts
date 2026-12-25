import { useCallback, useRef } from 'react';
import { t } from '../i18n';
import { downloadBlob } from '../lib/math';
import type { LayerViewState } from '../lib/editor/layerViewState';
import type { RoleDocument, SerializedLayerViewState } from '../types/role';

interface UseRoleFileActionsOptions {
  role: RoleDocument;
  committedRole?(): RoleDocument | undefined;
  collapsedGroupIds?: ReadonlySet<string>;
  layerViewState?: LayerViewState;
  captureFileScope(): () => boolean;
  importRole(
    role: RoleDocument,
    collapsedGroupIds?: readonly string[],
    layerViewState?: SerializedLayerViewState
  ): void;
  mergeImportedRole(role: RoleDocument, collapsedGroupIds?: readonly string[]): void;
  setStatus(status: string): void;
}

export function useRoleFileActions({
  role,
  committedRole,
  collapsedGroupIds,
  layerViewState,
  captureFileScope,
  importRole,
  mergeImportedRole,
  setStatus
}: UseRoleFileActionsOptions) {
  const importGenerationRef = useRef(0);
  const importRoleRef = useRef(importRole);
  const mergeImportedRoleRef = useRef(mergeImportedRole);
  importRoleRef.current = importRole;
  mergeImportedRoleRef.current = mergeImportedRole;

  const readRoleFile = useCallback(
    async (file: File, merge: boolean) => {
      const generation = merge ? importGenerationRef.current : (importGenerationRef.current += 1);
      const isCurrentScope = captureFileScope();
      const cancelled = () => {
        if (generation !== importGenerationRef.current) return true;
        if (isCurrentScope()) return false;
        setStatus(t('status.fileScopeChanged', { name: file.name }));
        return true;
      };
      setStatus(t(merge ? 'status.merging' : 'status.importing', { name: file.name }));
      try {
        const { parseRoleFileWithWorkerFallback } = await import('../lib/serialization/roleImportClient');
        if (cancelled()) return;
        const result = await parseRoleFileWithWorkerFallback(file);
        if (cancelled()) return;
        if (merge) {
          mergeImportedRoleRef.current(result.role, result.collapsedGroupIds);
        } else {
          importRoleRef.current(result.role, result.collapsedGroupIds, result.layerViewState);
        }
        const success = t(merge ? 'status.merged' : 'status.imported', { name: file.name });
        const warnings = result.warnings.join(' ');
        setStatus(warnings ? (merge ? `${success}. ${warnings}` : warnings) : success);
      } catch (error) {
        if (cancelled()) return;
        const message = error instanceof Error ? error.message : String(error);
        setStatus(t(merge ? 'status.mergeFailed' : 'status.importFailed', { message }));
      }
    },
    [captureFileScope, setStatus]
  );

  const handleImport = useCallback((file: File) => readRoleFile(file, false), [readRoleFile]);
  const handleMerge = useCallback((file: File) => readRoleFile(file, true), [readRoleFile]);

  const handleDownloadTwrole = useCallback(async () => {
    try {
      const exportRole = committedRole?.() ?? role;
      const { createTwroleBlobWithThumb } = await import('../lib/serialization/legacyTwroleExport');
      downloadBlob(await createTwroleBlobWithThumb(exportRole, collapsedGroupIds, layerViewState), 'role.twrole');
      setStatus(t('status.downloadedTwrole'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(t('status.exportFailed', { message }));
    }
  }, [collapsedGroupIds, committedRole, layerViewState, role, setStatus]);

  const handleExportJson = useCallback(async () => {
    try {
      const exportRole = committedRole?.() ?? role;
      const { createRoleJsonBlobWithThumb } = await import('../lib/serialization/legacyTwroleExport');
      downloadBlob(await createRoleJsonBlobWithThumb(exportRole, collapsedGroupIds, layerViewState), 'role.json');
      setStatus(t('status.exportedJson'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(t('status.exportFailed', { message }));
    }
  }, [collapsedGroupIds, committedRole, layerViewState, role, setStatus]);

  return {
    handleImport,
    handleMerge,
    handleDownloadTwrole,
    handleExportJson
  };
}
