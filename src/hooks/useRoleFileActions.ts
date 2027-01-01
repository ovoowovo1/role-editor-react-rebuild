import { useCallback, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import { createRoleFileQueue } from './roleFileQueue';
import { t } from '../i18n';
import { downloadBlob } from '../lib/math';
import type { LayerViewState } from '../lib/editor/layerViewState';
import type { PngExportBackground, PngExportMode, PngExportScale } from '../lib/stage/pngExportMath';
import type { RoleDocument, SerializedLayerViewState } from '../types/role';

export interface PngExportRequestOptions {
  mode: PngExportMode;
  scale: PngExportScale;
  background: PngExportBackground;
  trimTransparent: boolean;
}

interface UseRoleFileActionsOptions {
  roleRef: MutableRefObject<RoleDocument>;
  committedRole?(): RoleDocument | undefined;
  collapsedGroupIds?: ReadonlySet<string>;
  layerViewState?: LayerViewState;
  facingQuarterTurns?: number;
  bodyAnimationLabel?: string;
  captureFileScope(): () => boolean;
  importRole(role: RoleDocument, collapsedGroupIds?: readonly string[], layerViewState?: SerializedLayerViewState): void;
  mergeImportedRole(role: RoleDocument, collapsedGroupIds?: readonly string[]): void;
  setStatus(status: string): void;
}

export function useRoleFileActions({
  roleRef,
  committedRole,
  collapsedGroupIds,
  layerViewState,
  facingQuarterTurns = 0,
  bodyAnimationLabel = '',
  captureFileScope,
  importRole,
  mergeImportedRole,
  setStatus
}: UseRoleFileActionsOptions) {
  const [exportingPng, setExportingPng] = useState(false);
  const queueRef = useRef<ReturnType<typeof createRoleFileQueue> | null>(null);
  const commands = useRef({ importRole, mergeImportedRole });
  useLayoutEffect(() => {
    commands.current = { importRole, mergeImportedRole };
  }, [importRole, mergeImportedRole]);
  useLayoutEffect(
    () => () => {
      queueRef.current = null;
    },
    []
  );

  const readRoleFile = useCallback(
    (file: File, merge: boolean) => {
      if (!queueRef.current?.isCurrent()) {
        const valid = captureFileScope();
        const next: ReturnType<typeof createRoleFileQueue> = createRoleFileQueue(() => queueRef.current === next && valid());
        queueRef.current = next;
      }
      const queue = queueRef.current;
      const cancelled = () => {
        if (queue.isCurrent()) return false;
        if (queueRef.current === queue) setStatus(t('status.fileScopeChanged', { name: file.name }));
        return true;
      };
      return queue.enqueue(
        merge,
        async () => {
          setStatus(t(merge ? 'status.merging' : 'status.importing', { name: file.name }));
          try {
            const { parseRoleFileWithWorkerFallback } = await import('../lib/serialization/roleImportClient');
            if (cancelled()) return false;
            const result = await parseRoleFileWithWorkerFallback(file);
            if (cancelled()) return false;
            if (merge) {
              commands.current.mergeImportedRole(result.role, result.collapsedGroupIds);
            } else {
              commands.current.importRole(result.role, result.collapsedGroupIds, result.layerViewState);
            }
            const success = t(merge ? 'status.merged' : 'status.imported', { name: file.name });
            const warnings = result.warnings.join(' ');
            setStatus(warnings ? (merge ? `${success}. ${warnings}` : warnings) : success);
            return true;
          } catch (error) {
            if (cancelled()) return false;
            const message = error instanceof Error ? error.message : String(error);
            setStatus(t(merge ? 'status.mergeFailed' : 'status.importFailed', { message }));
            return false;
          }
        },
        () => setStatus(t('status.mergeSkipped', { name: file.name }))
      );
    },
    [captureFileScope, setStatus]
  );

  const handleImport = useCallback((file: File) => readRoleFile(file, false), [readRoleFile]);
  const handleMerge = useCallback((file: File) => readRoleFile(file, true), [readRoleFile]);

  const handleDownloadTwrole = useCallback(async () => {
    try {
      const exportRole = committedRole?.() ?? roleRef.current;
      const { createTwroleBlobWithThumb } = await import('../lib/serialization/legacyTwroleExport');
      downloadBlob(await createTwroleBlobWithThumb(exportRole, collapsedGroupIds, layerViewState), 'role.twrole');
      setStatus(t('status.downloadedTwrole'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(t('status.exportFailed', { message }));
    }
  }, [collapsedGroupIds, committedRole, layerViewState, roleRef, setStatus]);

  const handleExportJson = useCallback(async () => {
    try {
      const exportRole = committedRole?.() ?? roleRef.current;
      const { createRoleJsonBlobWithThumb } = await import('../lib/serialization/legacyTwroleExport');
      downloadBlob(await createRoleJsonBlobWithThumb(exportRole, collapsedGroupIds, layerViewState), 'role.json');
      setStatus(t('status.exportedJson'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(t('status.exportFailed', { message }));
    }
  }, [collapsedGroupIds, committedRole, layerViewState, roleRef, setStatus]);

  const handleExportPng = useCallback(
    async (options: PngExportRequestOptions, onSuccess?: () => void): Promise<boolean> => {
      setExportingPng(true);
      try {
        const exportRole = committedRole?.() ?? roleRef.current;
        const { buildPngExportFilename, renderRolePngBlob } = await import('../lib/stage/rolePngExport');
        const filename = buildPngExportFilename(options.mode, options.scale);
        const blob = await renderRolePngBlob(exportRole, {
          ...options,
          facingQuarterTurns,
          bodyAnimationLabel
        });
        downloadBlob(blob, filename);
        setStatus(t('status.exportedPng', { name: filename }));
        onSuccess?.();
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setStatus(t('status.exportPngFailed', { message }));
        return false;
      } finally {
        setExportingPng(false);
      }
    },
    [bodyAnimationLabel, committedRole, facingQuarterTurns, roleRef, setStatus]
  );

  return {
    exportingPng,
    handleImport,
    handleMerge,
    handleDownloadTwrole,
    handleExportJson,
    handleExportPng
  };
}
