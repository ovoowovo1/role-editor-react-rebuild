// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRole } from '../../data/options';
import { EMPTY_BLACK_AREA_FILL_DRAFT } from '../../types/blackAreaFill';
import { EMPTY_PIN_OUTLINE_DRAFT } from '../../types/pinOutline';
import { EditorStagePanel } from './EditorStagePanel';
import type { EditorApi, ReferenceState, ShellState } from './types';

vi.mock('../CharacterStage', () => ({
  CharacterStage: ({ stageScale }: { stageScale: number }) => <div data-testid="mock-character-stage" data-scale={stageScale} />
}));

afterEach(cleanup);

describe('EditorStagePanel', () => {
  it('renders lazy CharacterStage and EditControls with editor/shell props', async () => {
    const role = createDefaultRole();
    const editor = {
      role,
      selectedDecorationIds: [],
      selectedDecorations: [],
      stageScale: 1.5,
      stageMinScale: 0.5,
      stageMaxScale: 4,
      editDisabled: true,
      editValues: { rotate: 0, scale: 1, ratio: 1, posX: 0, posY: 0 },
      selectionScaleMin: 0.05,
      selectionScaleMax: 5,
      selectionRatioMin: 0.1,
      selectionRatioMax: 5,
      insertDraftSettings: { placement: 'top', index: '1', scopes: { palette: true, copy: true, mergeBatch: true } },
      beginTransient: vi.fn(),
      commitTransient: vi.fn(),
      cancelTransient: vi.fn(),
      updateSelectedTransform: vi.fn(),
      flipSelectionHorizontal: vi.fn(),
      mirrorCopySelectionHorizontal: vi.fn(),
      mirrorCopySelectionVertical: vi.fn(),
      centerMirrorCopySelectionHorizontal: vi.fn(),
      centerMirrorCopySelectionVertical: vi.fn(),
      setStageScale: vi.fn(),
      selectDecoration: vi.fn(),
      selectDecorations: vi.fn(),
      translateDecorations: vi.fn()
    } as unknown as EditorApi;

    const shell = {
      blackAreaFillMode: 'off',
      blackAreaFillDraft: EMPTY_BLACK_AREA_FILL_DRAFT,
      blackAreaFillActiveZoneDraft: EMPTY_PIN_OUTLINE_DRAFT,
      blackAreaFillPreview: null,
      pinOutlineMode: 'off',
      pinOutlineDraft: EMPTY_PIN_OUTLINE_DRAFT,
      brushFillActive: false,
      brushFillBrushSize: 20,
      brushFillMask: { points: [] },
      facingQuarterTurns: 0,
      bodyAnimationLabel: 'stand',
      bodyAnimationPlaying: false,
      bodyAnimationRestartKey: 0,
      playbackToolVisible: false,
      headGlowAlwaysOn: false,
      stageDecoClickSelect: true,
      setBrushFillMask: vi.fn(),
      setPinOutlineDraft: vi.fn(),
      updateBlackAreaFillActiveZoneDraft: vi.fn(),
      rotateFacing: vi.fn(),
      setWeaponModalOpen: vi.fn(),
      startWeaponAnimation: vi.fn(),
      stopWeaponAnimation: vi.fn(),
      restartWeaponAnimation: vi.fn(),
      togglePlaybackTool: vi.fn(),
      toggleHeadGlowAlwaysOn: vi.fn(),
      toggleStageDecoClickSelect: vi.fn()
    } as unknown as ShellState;

    const reference = {
      images: [],
      layerOrder: [],
      selectedId: null,
      selectedImage: null,
      selectImage: vi.fn(),
      beginTransform: vi.fn(),
      commitTransform: vi.fn(),
      cancelTransform: vi.fn(),
      updateImage: vi.fn()
    } as unknown as ReferenceState;

    render(<EditorStagePanel editor={editor} shell={shell} reference={reference} onClearSelection={vi.fn()} onCommitReferenceImageDrag={vi.fn()} />);

    expect(await screen.findByTestId('mock-character-stage')).toHaveAttribute('data-scale', '1.5');
    expect(screen.getByRole('group')).toBeInTheDocument();
  });
});
