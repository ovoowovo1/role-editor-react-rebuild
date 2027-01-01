// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { StageViewport } from './StageViewport';

afterEach(cleanup);

describe('StageViewport', () => {
  it('binds refs and applies zoomed class and scroll surface dimensions when stageScale > 1', () => {
    const viewportRef = createRef<HTMLDivElement | null>();
    const hostRef = createRef<HTMLDivElement | null>();
    const stageBgRef = createRef<HTMLDivElement | null>();

    const { container, rerender } = render(
      <StageViewport
        viewportRef={viewportRef}
        hostRef={hostRef}
        stageBgRef={stageBgRef}
        surfaceSize={{ width: 800, height: 600 }}
        viewportSize={{ width: 400, height: 300 }}
        stageScale={1}
      />
    );

    expect(viewportRef.current).toBeInstanceOf(HTMLDivElement);
    expect(hostRef.current).toBeInstanceOf(HTMLDivElement);
    expect(stageBgRef.current).toBeInstanceOf(HTMLDivElement);
    expect(container.querySelector('.stage-viewport')).not.toHaveClass('stage-viewport-zoomed');

    rerender(
      <StageViewport
        viewportRef={viewportRef}
        hostRef={hostRef}
        stageBgRef={stageBgRef}
        surfaceSize={{ width: 800, height: 600 }}
        viewportSize={{ width: 400, height: 300 }}
        stageScale={2}
      />
    );

    expect(container.querySelector('.stage-viewport')).toHaveClass('stage-viewport-zoomed');
    expect(container.querySelector('.stage-scroll-surface')).toHaveStyle({ width: '800px', height: '600px' });
  });
});
