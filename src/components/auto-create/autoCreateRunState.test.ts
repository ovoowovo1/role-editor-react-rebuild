import { describe, expect, it } from 'vitest';
import type {
  AutoCreateTwroleCheckpoint,
  AutoCreateTwroleProgress,
  AutoCreateTwroleResult
} from '../../lib/conversion/auto-create-twrole/contracts';
import {
  autoCreateRunReducer,
  INITIAL_AUTO_CREATE_RUN_STATE
} from './autoCreateRunState';

function makeProgress(
  stage: AutoCreateTwroleProgress['stage'],
  step: number,
  total: number,
  mse = 100
): AutoCreateTwroleProgress {
  return {
    stage,
    step,
    total,
    mse,
    active: 1,
    accepted: step,
    rejected: 0,
    pruned: 0,
    replaced: 0
  };
}

function makeResult(count = 1): AutoCreateTwroleResult {
  return {
    decorations: Array.from({ length: count }, (_, idx) => ({
      id: `d-${idx}`,
      code: 1,
      assetId: 'asset-1',
      name: `Deco ${idx}`,
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      visible: true,
      opacity: 1
    })),
    exportJson: [],
    previewDataUrl: 'data:image/png;base64,AA==',
    summary: {
      mse: 42,
      activeTiles: count,
      accepted: count,
      rejected: 0,
      pruned: 0,
      replaced: 0,
      elapsedMs: 10,
      sourceCount: 1,
      variantCount: 1,
      backend: 'js'
    }
  } as unknown as AutoCreateTwroleResult;
}

function makeCheckpoint(step: number): AutoCreateTwroleCheckpoint {
  return {
    progress: makeProgress('run', step, 10, 50 - step),
    result: makeResult(step),
    snapshot: { stage: 'add', step } as unknown as AutoCreateTwroleCheckpoint['snapshot']
  };
}

describe('autoCreateRunReducer', () => {
  it('handles fresh start -> progress -> checkpoint -> complete -> finish lifecycle', () => {
    const startProg = makeProgress('sources', 0, 5, 0);
    let state = autoCreateRunReducer(INITIAL_AUTO_CREATE_RUN_STATE, {
      type: 'start-run',
      initialProgress: startProg,
      isResume: false
    });
    expect(state.running).toBe(true);
    expect(state.stopping).toBe(false);
    expect(state.error).toBeNull();
    expect(state.progress).toEqual(startProg);

    const addProg = makeProgress('run', 1, 10, 88);
    state = autoCreateRunReducer(state, { type: 'record-progress', progress: addProg });
    expect(state.progress).toEqual(addProg);
    expect(state.mseHistory).toHaveLength(1);

    // Duplicate key is ignored
    state = autoCreateRunReducer(state, { type: 'record-progress', progress: addProg });
    expect(state.mseHistory).toHaveLength(1);

    const cp = makeCheckpoint(3);
    state = autoCreateRunReducer(state, { type: 'checkpoint', checkpoint: cp });
    expect(state.checkpoint).toBe(cp);
    expect(state.result).toBe(cp.result);
    expect(state.mseHistory).toHaveLength(2);

    const finalResult = makeResult(5);
    state = autoCreateRunReducer(state, { type: 'complete-run', result: finalResult });
    expect(state.result).toBe(finalResult);
    expect(state.checkpoint).toBeNull();

    state = autoCreateRunReducer(state, { type: 'finish-run' });
    expect(state.running).toBe(false);
    expect(state.stopping).toBe(false);
  });

  it('preserves result and mseHistory when resuming from a stopped checkpoint', () => {
    const cp = makeCheckpoint(2);
    let state = autoCreateRunReducer(INITIAL_AUTO_CREATE_RUN_STATE, {
      type: 'stopped-run',
      result: cp.result,
      checkpoint: cp
    });
    expect(state.checkpoint).toBe(cp);
    expect(state.result).toBe(cp.result);
    expect(state.mseHistory).toHaveLength(1);

    state = autoCreateRunReducer(state, {
      type: 'start-run',
      initialProgress: cp.progress,
      isResume: true
    });
    expect(state.running).toBe(true);
    expect(state.result).toBe(cp.result);
    expect(state.mseHistory).toHaveLength(1);
  });

  it('clears generated output and optionally clears error on reset-output', () => {
    const cp = makeCheckpoint(2);
    let state = autoCreateRunReducer(INITIAL_AUTO_CREATE_RUN_STATE, {
      type: 'stopped-run',
      result: cp.result,
      checkpoint: cp
    });
    state = autoCreateRunReducer(state, { type: 'set-error', message: 'boom' });
    state = autoCreateRunReducer(state, { type: 'mark-inserted' });

    const keptError = autoCreateRunReducer(state, { type: 'reset-output' });
    expect(keptError.result).toBeNull();
    expect(keptError.checkpoint).toBeNull();
    expect(keptError.inserted).toBe(false);
    expect(keptError.mseHistory).toEqual([]);
    expect(keptError.error).toBe('boom');

    const clearedError = autoCreateRunReducer(state, { type: 'reset-output', clearError: true });
    expect(clearedError.error).toBeNull();
  });

  it('manages workspace preview url and warning resets cleanly', () => {
    let state = autoCreateRunReducer(INITIAL_AUTO_CREATE_RUN_STATE, {
      type: 'set-workspace-preview-url',
      url: 'data:image/png;base64,123'
    });
    state = autoCreateRunReducer(state, {
      type: 'set-workspace-preview-warning',
      warning: 'warn'
    });
    expect(state.workspacePreviewUrl).toBe('data:image/png;base64,123');
    expect(state.workspacePreviewWarning).toBe('warn');

    state = autoCreateRunReducer(state, { type: 'reset-workspace-preview' });
    expect(state.workspacePreviewUrl).toBeNull();
    expect(state.workspacePreviewWarning).toBeNull();
  });
});
