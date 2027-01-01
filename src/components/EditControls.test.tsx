// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditControls } from './EditControls';
import type { EditControlsProps } from './edit-controls/types';

afterEach(cleanup);

function makeProps(overrides: Partial<EditControlsProps> = {}): EditControlsProps {
  return {
    disabled: false,
    editValues: { rotate: 0, scale: 1, ratio: 1, posX: 0, posY: 0 },
    playback: {
      bodyAnimationLabel: 'stand',
      bodyAnimationPlaying: false,
      playbackToolVisible: false,
      onOpenWeaponAnimation: vi.fn(),
      onStartWeaponAnimation: vi.fn(),
      onStopWeaponAnimation: vi.fn(),
      onRestartWeaponAnimation: vi.fn(),
      onTogglePlaybackTool: vi.fn()
    },
    stageOptions: {
      headGlowAlwaysOn: false,
      stageDecoClickSelect: true,
      facingQuarterTurns: 0,
      stageScale: 1,
      stageMinScale: 0.5,
      stageMaxScale: 4,
      onFaceRotate: vi.fn(),
      onToggleHeadGlowAlwaysOn: vi.fn(),
      onToggleStageDecoClickSelect: vi.fn(),
      onStageScaleChange: vi.fn()
    },
    limits: {
      positionRange: 300,
      selectionScaleMin: 0.05,
      selectionScaleMax: 5,
      selectionRatioMin: 0.1,
      selectionRatioMax: 5
    },
    transformHandlers: {
      onBeginTransient: vi.fn(),
      onCommitTransient: vi.fn(),
      onCancelSelection: vi.fn(),
      onTransformChange: vi.fn()
    },
    mirrorActions: {
      onFlip: vi.fn(),
      onMirrorCopyHorizontal: vi.fn(),
      onMirrorCopyVertical: vi.fn(),
      onCenterMirrorCopyHorizontal: vi.fn(),
      onCenterMirrorCopyVertical: vi.fn()
    },
    ...overrides
  };
}

describe('EditControls', () => {
  it('renders transform sliders by default and disables section when selection is locked', () => {
    const { container, rerender } = render(<EditControls {...makeProps()} />);
    expect(container.querySelector('.edit-function')).not.toHaveClass('disabled');
    expect(screen.getAllByRole('slider').length).toBeGreaterThanOrEqual(5);

    rerender(<EditControls {...makeProps({ selectionLocked: true })} />);
    expect(container.querySelector('.edit-function')).toHaveClass('disabled');
  });

  it('switches from TransformRangePanel to ReferenceImageControls when a reference image is selected', () => {
    render(
      <EditControls
        {...makeProps({
          referenceImage: {
            id: 'ref-1',
            name: 'sketch.png',
            src: 'data:image/png;base64,iVBORw0KGgo=',
            width: 100,
            height: 100,
            x: 10,
            y: 20,
            scale: 1,
            opacity: 0.6,
            visible: true
          }
        })}
      />
    );

    expect(screen.getByTestId('reference-image-scale-range')).toBeInTheDocument();
    expect(screen.getByTestId('reference-image-opacity-range')).toBeInTheDocument();
  });
});
