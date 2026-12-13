import type {
  AutoCreateTwroleCheckpoint,
  AutoCreateTwroleProgress,
  AutoCreateTwroleResult
} from '../../lib/conversion/auto-create-twrole/contracts';
import {
  MAX_MSE_HISTORY_POINTS,
  mseHistoryPoint,
  shouldRecordMseProgress,
  type MseHistoryPoint
} from './AutoCreateMseChart';

export interface AutoCreateRunState {
  result: AutoCreateTwroleResult | null;
  progress: AutoCreateTwroleProgress | null;
  mseHistory: MseHistoryPoint[];
  checkpoint: AutoCreateTwroleCheckpoint | null;
  running: boolean;
  stopping: boolean;
  inserted: boolean;
  error: string | null;
  workspacePreviewUrl: string | null;
  workspacePreviewWarning: string | null;
}

export const INITIAL_AUTO_CREATE_RUN_STATE: AutoCreateRunState = {
  result: null,
  progress: null,
  mseHistory: [],
  checkpoint: null,
  running: false,
  stopping: false,
  inserted: false,
  error: null,
  workspacePreviewUrl: null,
  workspacePreviewWarning: null
};

export type AutoCreateRunAction =
  | { type: 'reset-output'; clearError?: boolean }
  | { type: 'set-error'; message: string | null }
  | { type: 'start-run'; initialProgress: AutoCreateTwroleProgress; isResume: boolean }
  | { type: 'record-progress'; progress: AutoCreateTwroleProgress }
  | { type: 'checkpoint'; checkpoint: AutoCreateTwroleCheckpoint }
  | { type: 'complete-run'; result: AutoCreateTwroleResult }
  | { type: 'stopped-run'; result: AutoCreateTwroleResult; checkpoint: AutoCreateTwroleCheckpoint }
  | { type: 'request-stop' }
  | { type: 'finish-run' }
  | { type: 'mark-inserted' }
  | { type: 'reset-workspace-preview' }
  | { type: 'set-workspace-preview-url'; url: string }
  | { type: 'set-workspace-preview-warning'; warning: string };

function appendMsePoint(
  current: MseHistoryPoint[],
  nextProgress: AutoCreateTwroleProgress
): MseHistoryPoint[] {
  if (!shouldRecordMseProgress(nextProgress)) return current;
  const nextPoint = mseHistoryPoint(nextProgress);
  if (current.some((point) => point.key === nextPoint.key)) return current;
  const next = [...current, nextPoint];
  return next.length > MAX_MSE_HISTORY_POINTS ? next.slice(-MAX_MSE_HISTORY_POINTS) : next;
}

export function autoCreateRunReducer(
  state: AutoCreateRunState,
  action: AutoCreateRunAction
): AutoCreateRunState {
  switch (action.type) {
    case 'reset-output':
      return {
        ...state,
        result: null,
        checkpoint: null,
        stopping: false,
        inserted: false,
        progress: null,
        mseHistory: [],
        error: action.clearError ? null : state.error
      };
    case 'set-error':
      return {
        ...state,
        error: action.message
      };
    case 'start-run':
      return {
        ...state,
        running: true,
        stopping: false,
        error: null,
        inserted: false,
        progress: action.initialProgress,
        result: action.isResume ? state.result : null,
        mseHistory: action.isResume ? state.mseHistory : []
      };
    case 'record-progress':
      return {
        ...state,
        progress: action.progress,
        mseHistory: appendMsePoint(state.mseHistory, action.progress)
      };
    case 'checkpoint':
      return {
        ...state,
        checkpoint: action.checkpoint,
        result: action.checkpoint.result,
        inserted: false,
        progress: action.checkpoint.progress,
        mseHistory: appendMsePoint(state.mseHistory, action.checkpoint.progress)
      };
    case 'complete-run':
      return {
        ...state,
        result: action.result,
        checkpoint: null
      };
    case 'stopped-run':
      return {
        ...state,
        result: action.result,
        checkpoint: action.checkpoint,
        inserted: false,
        error: null,
        progress: action.checkpoint.progress,
        mseHistory: appendMsePoint(state.mseHistory, action.checkpoint.progress)
      };
    case 'request-stop':
      return state.stopping ? state : { ...state, stopping: true };
    case 'finish-run':
      return {
        ...state,
        running: false,
        stopping: false
      };
    case 'mark-inserted':
      return state.inserted ? state : { ...state, inserted: true };
    case 'reset-workspace-preview':
      return state.workspacePreviewUrl === null && state.workspacePreviewWarning === null
        ? state
        : {
            ...state,
            workspacePreviewUrl: null,
            workspacePreviewWarning: null
          };
    case 'set-workspace-preview-url':
      return {
        ...state,
        workspacePreviewUrl: action.url
      };
    case 'set-workspace-preview-warning':
      return {
        ...state,
        workspacePreviewWarning: action.warning
      };
  }
}
