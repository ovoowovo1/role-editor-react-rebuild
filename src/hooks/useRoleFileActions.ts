import { useCallback } from 'react';
import { t } from '../i18n';
import { downloadBlob } from '../lib/math';
import type { RoleDocument } from '../types/role';

interface UseRoleFileActionsOptions {
  role: RoleDocument;
  committedRole?(): RoleDocument | undefined;
  collapsedGroupIds?: ReadonlySet<string>;
  captureFileScope(): () => boolean;
  importRole(role: RoleDocument, collapsedGroupIds?: readonly string[]): void;
  mergeImportedRole(role: RoleDocument, collapsedGroupIds?: readonly string[]): void;
  setStatus(status: string): void;
}

export function useRoleFileActions({
  role,
  committedRole,
  collapsedGroupIds,
  captureFileScope,
  importRole,
  mergeImportedRole,
  setStatus
}: UseRoleFileActionsOptions) {
  const readRoleFile = useCallback(
    async (file: File, merge: boolean) => {
      const isCurrentScope = captureFileScope();
      const cancelled = () => {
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
        const apply = merge ? mergeImportedRole : importRole;
        apply(result.role, result.collapsedGroupIds);
        const success = t(merge ? 'status.merged' : 'status.imported', { name: file.name });
        const warnings = result.warnings.join(' ');
        setStatus(warnings ? (merge ? `${success}. ${warnings}` : warnings) : success);
      } catch (error) {
        if (cancelled()) return;
        const message = error instanceof Error ? error.message : String(error);
        setStatus(t(merge ? 'status.mergeFailed' : 'status.importFailed', { message }));
      }
    },
    [captureFileScope, importRole, mergeImportedRole, setStatus]
  );

  const handleImport = useCallback((file: File) => readRoleFile(file, false), [readRoleFile]);
  const handleMerge = useCallback((file: File) => readRoleFile(file, true), [readRoleFile]);

  const handleDownloadTwrole = useCallback(async () => {
    try {
      const exportRole = committedRole?.() ?? role;
      const { createTwroleBlobWithThumb } = await import('../lib/serialization/legacyTwroleExport');
      downloadBlob(await createTwroleBlobWithThumb(exportRole, collapsedGroupIds), 'role.twrole');
      setStatus(t('status.downloadedTwrole'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(`Export failed: ${message}`);
    }
  }, [collapsedGroupIds, committedRole, role, setStatus]);

  const handleExportJson = useCallback(async () => {
    try {
      const exportRole = committedRole?.() ?? role;
      const { createRoleJsonBlobWithThumb } = await import('../lib/serialization/legacyTwroleExport');
      downloadBlob(await createRoleJsonBlobWithThumb(exportRole, collapsedGroupIds), 'role.json');
      setStatus(t('status.exportedJson'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(`Export failed: ${message}`);
    }
  }, [collapsedGroupIds, committedRole, role, setStatus]);

  return {
    handleImport,
    handleMerge,
    handleDownloadTwrole,
    handleExportJson
  };
}
