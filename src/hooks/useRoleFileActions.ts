import { useCallback } from 'react';
import { t } from '../i18n';
import { downloadBlob } from '../lib/math';
import type { RoleDocument } from '../types/role';

interface UseRoleFileActionsOptions {
  role: RoleDocument;
  committedRole?(): RoleDocument | undefined;
  collapsedGroupIds?: ReadonlySet<string>;
  importRole(role: RoleDocument, collapsedGroupIds?: readonly string[]): void;
  mergeImportedRole(role: RoleDocument, collapsedGroupIds?: readonly string[]): void;
  setStatus(status: string): void;
}

export function useRoleFileActions({
  role,
  committedRole,
  collapsedGroupIds,
  importRole,
  mergeImportedRole,
  setStatus
}: UseRoleFileActionsOptions) {
  const handleImport = useCallback(
    async (file: File) => {
      setStatus(t('status.importing', { name: file.name }));
      try {
        const { parseRoleFileWithWorkerFallback } = await import('../lib/serialization/roleImportClient');
        const result = await parseRoleFileWithWorkerFallback(file);
        importRole(result.role, result.collapsedGroupIds);
        setStatus(result.warnings.length ? result.warnings.join(' ') : t('status.imported', { name: file.name }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setStatus(t('status.importFailed', { message }));
      }
    },
    [importRole, setStatus]
  );

  const handleMerge = useCallback(
    async (file: File) => {
      setStatus(t('status.merging', { name: file.name }));
      try {
        const { parseRoleFileWithWorkerFallback } = await import('../lib/serialization/roleImportClient');
        const result = await parseRoleFileWithWorkerFallback(file);
        mergeImportedRole(result.role, result.collapsedGroupIds);
        setStatus(result.warnings.length ? `${t('status.merged', { name: file.name })}. ${result.warnings.join(' ')}` : t('status.merged', { name: file.name }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setStatus(t('status.mergeFailed', { message }));
      }
    },
    [mergeImportedRole, setStatus]
  );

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
