import { useCommittedRef } from '../../hooks/useCommittedRef';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { t } from '../../i18n';
import type { DecorationLayer, PartOption, RoleDocument } from '../../types/role';
import {
  DEFAULT_AUTO_CREATE_TWROLE_SETTINGS,
  isAutoCreateTwroleStoppedError,
  type AutoCreateTwroleProgress,
  type AutoCreateTwroleSettings
} from '../../lib/conversion/auto-create-twrole/contracts';
import { canRunAutoCreateTwroleWorker, runAutoCreateTwroleInWorker } from '../../lib/conversion/autoCreateTwroleWorkerClient';
import { settingsForScope, type InsertDraftSettings } from '../../lib/editor/editorInsertSettings';
import { insertDecorationBatchIntoRole } from '../../lib/editor/editorImportMerge';
import {
  preloadAutoCreateMseChartCanvas,
  shouldRecordMseProgress
} from './AutoCreateMseChart';
import {
  downloadBlob,
  isAutoCreateEmptyTargetError,
  isAutoCreateNoPlacementAreaError,
  isImageFile,
  toSafeInteger,
  withAutoCreateLogEvery,
  withAutoCreateProcessPreview
} from './autoCreatePanelUtils';
import {
  autoCreateRunReducer,
  INITIAL_AUTO_CREATE_RUN_STATE
} from './autoCreateRunState';
import { useAutoCreateSourceFilter } from './useAutoCreateSourceFilter';
import { useAutoCreateWorkspacePreview } from './useAutoCreateWorkspacePreview';

export type AutoCreateNumericSettingKey = 'tiles' | 'tileBudget' | 'logEvery';

interface UseAutoCreateControllerOptions {
  decoOptions: PartOption[];
  role: RoleDocument;
  insertDraftSettings: InsertDraftSettings;
  onInsert(decorations: DecorationLayer[], groupName: string): number;
  onStatus(message: string): void;
}

function preloadChartIfNeeded(progress: AutoCreateTwroleProgress): void {
  if (shouldRecordMseProgress(progress)) {
    preloadAutoCreateMseChartCanvas();
  }
}

export function useAutoCreateController({
  decoOptions,
  role,
  insertDraftSettings,
  onInsert,
  onStatus
}: UseAutoCreateControllerOptions) {
  const [settings, setSettings] = useState<AutoCreateTwroleSettings>(DEFAULT_AUTO_CREATE_TWROLE_SETTINGS);
  const [file, setFile] = useState<File | null>(null);
  const [targetPreviewUrl, setTargetPreviewUrl] = useState<string | null>(null);
  const [runState, dispatchRun] = useReducer(autoCreateRunReducer, INITIAL_AUTO_CREATE_RUN_STATE);
  const {
    result,
    progress,
    mseHistory,
    checkpoint,
    running,
    stopping,
    inserted,
    error,
    workspacePreviewUrl,
    workspacePreviewWarning
  } = runState;
  const workerAvailable = useMemo(() => canRunAutoCreateTwroleWorker(), []);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const roleRef = useCommittedRef(role);
  const onStatusRef = useCommittedRef(onStatus);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!targetPreviewUrl) return;
    return () => {
      URL.revokeObjectURL(targetPreviewUrl);
    };
  }, [targetPreviewUrl]);

  useAutoCreateWorkspacePreview({
    result,
    running,
    roleRef,
    onStatusRef,
    dispatchRun
  });

  const resetGeneratedOutput = useCallback(() => {
    dispatchRun({ type: 'reset-output' });
  }, []);

  const sourceFilter = useAutoCreateSourceFilter(decoOptions, resetGeneratedOutput);
  const { filteredDecoOptions } = sourceFilter;

  const progressPercent = useMemo(() => {
    if (!progress || progress.total <= 0) return 0;
    return Math.max(0, Math.min(100, (progress.step / progress.total) * 100));
  }, [progress]);

  const stageLabel = progress ? t(`autoCreate.progress.${progress.stage}`) : t('autoCreate.progressIdle');
  const savePreviewDuringProcess = settings.exportEvery > 0;

  const recordProgress = useCallback((nextProgress: AutoCreateTwroleProgress) => {
    preloadChartIfNeeded(nextProgress);
    dispatchRun({ type: 'record-progress', progress: nextProgress });
  }, []);

  const acceptFile = (incoming: File | null | undefined) => {
    if (!incoming) return;
    if (!isImageFile(incoming)) {
      dispatchRun({ type: 'set-error', message: t('autoCreate.error.fileType') });
      return;
    }

    setTargetPreviewUrl(URL.createObjectURL(incoming));
    setFile(incoming);
    dispatchRun({ type: 'reset-output', clearError: true });
  };

  const patchNumber = (key: AutoCreateNumericSettingKey, rawValue: string) => {
    setSettings((current) => {
      const nextValue = toSafeInteger(rawValue, current[key]);
      if (key === 'tiles') return { ...current, tiles: Math.max(1, nextValue) };
      if (key === 'tileBudget') return { ...current, tileBudget: Math.max(0, nextValue) };
      return withAutoCreateLogEvery(current, Math.max(1, nextValue));
    });
    dispatchRun({ type: 'reset-output' });
  };

  const patchSavePreview = (checked: boolean) => {
    setSettings((current) => withAutoCreateProcessPreview(current, checked));
  };

  const convert = async () => {
    if (!file || running || filteredDecoOptions.length === 0) return;
    if (!workerAvailable) {
      const message = t('autoCreate.error.workerUnavailable');
      dispatchRun({ type: 'set-error', message });
      onStatusRef.current(t('status.autoCreateFailed', { message }));
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const resumeSnapshot = checkpoint?.snapshot ?? null;

    dispatchRun({
      type: 'start-run',
      isResume: Boolean(resumeSnapshot),
      initialProgress:
        resumeSnapshot && checkpoint
          ? checkpoint.progress
          : {
              stage: 'sources',
              step: 0,
              total: Math.max(1, filteredDecoOptions.length),
              mse: 0,
              active: 0,
              accepted: 0,
              rejected: 0,
              pruned: 0,
              replaced: 0
            }
    });

    try {
      const next = await runAutoCreateTwroleInWorker({
        targetFile: file,
        decoOptions: filteredDecoOptions,
        settings,
        resumeSnapshot,
        signal: controller.signal,
        onProgress: recordProgress,
        onCheckpoint: (nextCheckpoint) => {
          if (!mountedRef.current) return;
          preloadChartIfNeeded(nextCheckpoint.progress);
          dispatchRun({ type: 'checkpoint', checkpoint: nextCheckpoint });
        }
      });
      if (!mountedRef.current) return;
      dispatchRun({ type: 'complete-run', result: next });
      onStatusRef.current(t('status.autoCreateConverted', { count: next.decorations.length }));
    } catch (err) {
      if (!mountedRef.current) return;
      if (isAutoCreateTwroleStoppedError(err)) {
        preloadChartIfNeeded(err.checkpoint.progress);
        dispatchRun({
          type: 'stopped-run',
          result: err.result,
          checkpoint: err.checkpoint
        });
        onStatusRef.current(t('status.autoCreateStopped'));
      } else if ((err as DOMException)?.name === 'AbortError') {
        dispatchRun({ type: 'set-error', message: t('autoCreate.error.aborted') });
        onStatusRef.current(t('status.autoCreateStopped'));
      } else {
        const message = isAutoCreateEmptyTargetError(err)
          ? t('autoCreate.error.emptyTarget')
          : isAutoCreateNoPlacementAreaError(err)
            ? t('autoCreate.error.noPlacementArea')
            : err instanceof Error
              ? err.message
              : String(err);
        dispatchRun({ type: 'set-error', message });
        onStatusRef.current(t('status.autoCreateFailed', { message }));
      }
    } finally {
      if (mountedRef.current) dispatchRun({ type: 'finish-run' });
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const stop = () => {
    if (!abortRef.current || stopping) return;
    dispatchRun({ type: 'request-stop' });
    abortRef.current.abort();
  };

  const insert = () => {
    if (!result || inserted) return;
    const count = onInsert(result.decorations, t('autoCreate.groupName.default'));
    if (count <= 0) return;
    dispatchRun({ type: 'mark-inserted' });
    onStatus(t('status.autoCreateInserted', { count }));
  };

  const downloadExportJson = () => {
    if (!result) return;
    downloadBlob(
      new Blob([JSON.stringify(result.exportJson, null, 2)], { type: 'application/json' }),
      'export2.json'
    );
  };

  const downloadTwrole = async () => {
    if (!result) return;
    const scopedSettings = settingsForScope(insertDraftSettings, insertDraftSettings.scopes.mergeBatch);
    const merged = insertDecorationBatchIntoRole(roleRef.current, result.decorations, t('autoCreate.groupName.default'), scopedSettings);
    if (!merged) return;
    const baseName = file?.name.replace(/\.[^.]+$/, '') || 'auto-create';
    try {
      const { createTwroleBlobWithThumb } = await import('../../lib/serialization/legacyTwroleExport');
      downloadBlob(await createTwroleBlobWithThumb(merged.role), baseName + '.twrole');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      onStatusRef.current(t('status.autoCreateFailed', { message }));
    }
  };

  return {
    settings,
    file,
    targetPreviewUrl,
    result,
    progress,
    mseHistory,
    checkpoint,
    running,
    stopping,
    inserted,
    error,
    workspacePreviewUrl,
    workspacePreviewWarning,
    workerAvailable,
    ...sourceFilter,
    progressPercent,
    stageLabel,
    savePreviewDuringProcess,
    acceptFile,
    patchNumber,
    patchSavePreview,
    convert,
    stop,
    insert,
    downloadExportJson,
    downloadTwrole
  };
}
