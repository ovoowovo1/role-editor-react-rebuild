import type { useReferenceImageLayers } from '../../hooks/useReferenceImageLayers';
import type { useRoleEditor } from '../../hooks/useRoleEditor';
import type { useEditorShellUiState } from './useEditorShellUiState';

export type EditorApi = ReturnType<typeof useRoleEditor>;
export type ShellState = ReturnType<typeof useEditorShellUiState>;
export type ReferenceState = ReturnType<typeof useReferenceImageLayers>;
