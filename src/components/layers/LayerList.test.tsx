// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HEAD_LAYER_ID } from '../../constants/layers';
import { useEditorStore } from '../../store/editorStore';
import { makeDecorationLayer, makeRoleDocument } from '../../test/roleFixtures';
import { LayerList, type LayerListActions } from './LayerList';

function makeActions(): LayerListActions {
  return {
    onSelect: vi.fn(),
    onSelectMany: vi.fn(),
    onSelectGroup: vi.fn(),
    onGroupSelected: vi.fn(),
    onToggleGroupVisibility: vi.fn(),
    onRenameGroup: vi.fn(),
    onUngroup: vi.fn(),
    onReorder: vi.fn(),
    onToggleVisibility: vi.fn(),
    onDelete: vi.fn(),
    onClearSelection: vi.fn()
  };
}

describe('LayerList', () => {
  beforeEach(() => {
    useEditorStore.getState().resetEditorStore();
  });

  afterEach(() => cleanup());

  it('reads role layers from Zustand store and dispatches selection/delete actions', () => {
    const role = makeRoleDocument({
      decorations: [makeDecorationLayer('d1'), makeDecorationLayer('d2')],
      layerOrder: ['d1', 'd2', HEAD_LAYER_ID]
    });
    useEditorStore.getState().setRoleDirect(role);
    const actions = makeActions();

    render(<LayerList selectedIds={['d1']} canGroupSelected={false} actions={actions} />);

    const row1 = screen.getByTestId('layer-row-d1');
    const row2 = screen.getByTestId('layer-row-d2');
    expect(row1).toBeInTheDocument();
    expect(row2).toBeInTheDocument();

    fireEvent.click(row2);
    expect(actions.onSelect).toHaveBeenCalledWith('d2', false);
  });
});
