import { type MutableRefObject, useLayoutEffect, useRef, useState } from 'react';
import { t } from '../i18n';
import type { LayerViewState } from '../lib/editor/layerViewState';
import { downloadBlob } from '../lib/math';
import type { PngExportBackground, PngExportMode, PngExportScale } from '../lib/stage/pngExportMath';
import type { RoleDocument, SerializedLayerViewState } from '../types/role';
import { createRoleFileQueue } from './roleFileQueue';
import { useStableController } from './useStableController';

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

export function useRoleFileActions(options: UseRoleFileActionsOptions) {
  const [exportingPng, setExportingPng] = useState(false);
  const queueRef = useRef<ReturnType<typeof createRoleFileQueue> | null>(null);
  useLayoutEffect(
    () => () => {
      queueRef.current = null;
    },
    []
  );

  const actions = useStableController(options, get => {
    const readRoleFile = (file: File, merge: boolean) => {
      const { captureFileScope, setStatus } = get();
      if (!queueRef.current?.isCurrent()) {
        const valid = captureFileScope();
        const next: ReturnType<typeof createRoleFileQueue> = createRoleFileQueue(() => queueRef.current === next && valid());
        queueRef.current = next;
      }
      const queue = queueRef.current;
      const cancelled = () => {
        if (queue.isCurrent()) return false;
        if (queueRef.current === queue) get().setStatus(t('status.fileScopeChanged', { name: file.name }));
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
            const latest = get();
            if (merge) {
              latest.mergeImportedRole(result.role, result.collapsedGroupIds);
            } else {
              latest.importRole(result.role, result.collapsedGroupIds, result.layerViewState);
            }
            const success = t(merge ? 'status.merged' : 'status.imported', { name: file.name });
            const warnings = result.warnings.join(' ');
            latest.setStatus(warnings ? (merge ? `${success}. ${warnings}` : warnings) : success);
            return true;
          } catch (error) {
            if (cancelled()) return false;
            const message = error instanceof Error ? error.message : String(error);
            get().setStatus(t(merge ? 'status.mergeFailed' : 'status.importFailed', { message }));
            return false;
          }
        },
        () => get().setStatus(t('status.mergeSkipped', { name: file.name }))
      );
    };

    return {
      handleImport: (file: File) => readRoleFile(file, false),
      handleMerge: (file: File) => readRoleFile(file, true),
      async handleDownloadTwrole() {
        const { committedRole, roleRef, collapsedGroupIds, layerViewState, setStatus } = get();
        try {
          const exportRole = committedRole?.() ?? roleRef.current;
          const { createTwroleBlobWithThumb } = await import('../lib/serialization/legacyTwroleExport');
          downloadBlob(await createTwroleBlobWithThumb(exportRole, collapsedGroupIds, layerViewState), 'role.twrole');
          setStatus(t('status.downloadedTwrole'));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          setStatus(t('status.exportFailed', { message }));
        }
      },
      async handleExportJson() {
        const { committedRole, roleRef, collapsedGroupIds, layerViewState, setStatus } = get();
        try {
          const exportRole = committedRole?.() ?? roleRef.current;
          const { createRoleJsonBlobWithThumb } = await import('../lib/serialization/legacyTwroleExport');
          downloadBlob(await createRoleJsonBlobWithThumb(exportRole, collapsedGroupIds, layerViewState), 'role.json');
          setStatus(t('status.exportedJson'));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          setStatus(t('status.exportFailed', { message }));
        }
      },
      async handleExportPng(reqOptions: PngExportRequestOptions, onSuccess?: () => void): Promise<boolean> {
        const { committedRole, roleRef, facingQuarterTurns = 0, bodyAnimationLabel = '', setStatus } = get();
        setExportingPng(true);
        try {
          const exportRole = committedRole?.() ?? roleRef.current;
          const { buildPngExportFilename, renderRolePngBlob } = await import('../lib/stage/rolePngExport');
          const filename = buildPngExportFilename(reqOptions.mode, reqOptions.scale);
          const blob = await renderRolePngBlob(exportRole, {
            ...reqOptions,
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
      }
    };
  });

  return {
    exportingPng,
    ...actions
  };
}
