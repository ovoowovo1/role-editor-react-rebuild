// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultRole } from '../data/options';

vi.mock('./character-stage/stageEffects', () => ({
  useDeferredStageSync: () => ({ scheduleDeferredStageSync: vi.fn(), cancelDeferredStageSync: vi.fn() }),
  usePixiApplicationLifecycle: vi.fn(),
  useStageSurfaceMetrics: () => ({ surfaceSize: { width: 400, height: 400 }, viewportSize: { width: 400, height: 400 } }),
  useStageTransform: vi.fn(),
  useStageDisplaySync: vi.fn(),
  useBodyAnimationPlayback: vi.fn()
}));

vi.mock('./character-stage/stageSceneLifecycle', () => ({
  useStageSceneLifecycle: vi.fn()
}));

import { CharacterStage } from './CharacterStage';

afterEach(cleanup);

describe('CharacterStage', () => {
  it('mounts StageViewport with pixi host and wires lifecycle hooks cleanly', () => {
    const { container } = render(
      <CharacterStage
        role={createDefaultRole()}
        selectedIds={[]}
        selectedReferenceImageId={null}
        referenceImages={[]}
        layerOrder={[]}
        stageScale={1}
        facingQuarterTurns={0}
        playback={{ bodyAnimationLabel: 'stand', bodyAnimationPlaying: false, bodyAnimationRestartKey: 0 }}
        handlers={{
          onSelectDecoration: vi.fn(),
          onClearSelection: vi.fn(),
          onCommitDrag: vi.fn(),
          onCommitReferenceImageDrag: vi.fn()
        }}
      />
    );

    expect(container.querySelector('.stage-panel')).toBeInTheDocument();
    expect(container.querySelector('.pixi-host')).toBeInTheDocument();
  });
});
