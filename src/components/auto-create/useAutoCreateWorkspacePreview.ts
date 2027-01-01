import { useEffect, useState, type Dispatch, type MutableRefObject } from 'react';
import { t } from '../../i18n';
import type { AutoCreateTwroleResult } from '../../lib/conversion/auto-create-twrole/contracts';
import type { RoleDocument } from '../../types/role';
import type { AutoCreateRunAction } from './autoCreateRunState';
import {
  AUTO_CREATE_CANONICAL_PREVIEW_PERFORMANCE,
  renderAutoCreateWorkspacePreview,
  shouldRenderAutoCreateWorkspacePreview,
  WorkspacePreviewRequestGate
} from './autoCreateWorkspacePreview';

export function useAutoCreateWorkspacePreview({
  result,
  running,
  roleRef,
  onStatusRef,
  dispatchRun
}: {
  result: AutoCreateTwroleResult | null;
  running: boolean;
  roleRef: MutableRefObject<RoleDocument>;
  onStatusRef: MutableRefObject<(message: string) => void>;
  dispatchRun: Dispatch<AutoCreateRunAction>;
}): void {
  const [workspacePreviewGate] = useState(() => new WorkspacePreviewRequestGate());

  useEffect(() => {
    const gate = workspacePreviewGate;
    const requestRevision = gate.begin();
    dispatchRun({ type: 'reset-workspace-preview' });
    if (!shouldRenderAutoCreateWorkspacePreview(result, running)) {
      return () => {
        if (gate.isCurrent(requestRevision)) gate.invalidate();
      };
    }

    const startMark = `${AUTO_CREATE_CANONICAL_PREVIEW_PERFORMANCE.startPrefix}${requestRevision}`;
    const endMark = `${AUTO_CREATE_CANONICAL_PREVIEW_PERFORMANCE.endPrefix}${requestRevision}`;
    const previewPerformance = globalThis.performance;
    const canMeasurePreview = typeof previewPerformance?.mark === 'function'
      && typeof previewPerformance?.measure === 'function';
    if (canMeasurePreview) previewPerformance.mark(startMark);

    void renderAutoCreateWorkspacePreview({ role: roleRef.current, result })
      .then((preview) => {
        if (!gate.isCurrent(requestRevision)) return;
        dispatchRun({ type: 'set-workspace-preview-url', url: preview.dataUrl });
      })
      .catch((previewError: unknown) => {
        if (!gate.isCurrent(requestRevision)) return;
        const detail = previewError instanceof Error ? previewError.message : String(previewError);
        const message = t('autoCreate.warning.previewRenderFailed', { message: detail });
        // Worker pixels are only a loading placeholder. Once the canonical
        // Pixi render has failed, do not keep showing a preview that may differ
        // from what insertion would display in the workspace.
        dispatchRun({ type: 'set-workspace-preview-warning', warning: message });
        onStatusRef.current(message);
      })
      .finally(() => {
        if (!canMeasurePreview) return;
        try {
          previewPerformance.mark(endMark);
          previewPerformance.measure(AUTO_CREATE_CANONICAL_PREVIEW_PERFORMANCE.measure, startMark, endMark);
        } catch {
          // Diagnostics must never change preview behavior if entries were
          // externally cleared while the asynchronous render was in flight.
        }
      });

    return () => {
      if (gate.isCurrent(requestRevision)) gate.invalidate();
    };
  }, [dispatchRun, onStatusRef, result, roleRef, running, workspacePreviewGate]);
}
