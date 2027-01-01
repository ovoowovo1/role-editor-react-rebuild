// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { BlackFillV2Progress, BlackFillV2Result } from '../../lib/conversion/black-fill-v2/types';
import { BlackAreaFillPreview, FillStats } from './BlackAreaFillPreviewGrid';

afterEach(cleanup);

const sampleResult: BlackFillV2Result = {
  white: false,
  decorations: [],
  originalLayerCount: 12,
  coveredRatio: 0.992,
  verification: { scale: 8, covered: 992, total: 1000 },
  spillSamples: 0,
  leakSamples: 2,
  leakRatio: 0.002,
  visibleColorSamples: 1,
  exposedSamples: 0,
  backgroundLoss: 0.001,
  largestLeakArea: 1
};

describe('BlackAreaFillPreviewGrid', () => {
  it('renders FillStats metrics', () => {
    render(<FillStats result={sampleResult} />);

    expect(screen.getByTestId('black-fill-original-layers')).toHaveTextContent('12');
    expect(screen.getByTestId('black-fill-stat-layers')).toHaveTextContent('0');
  });

  it('renders BlackAreaFillPreview progress summary', () => {
    const progress: BlackFillV2Progress = {
      pass: 1,
      phase: 'layout',
      layouts: 42,
      elapsedMs: 3200,
      best: sampleResult
    };

    render(<BlackAreaFillPreview progress={progress} />);

    expect(screen.getByTestId('black-fill-v2-preview')).toBeInTheDocument();
    expect(screen.getByTestId('fill-verified-samples')).toHaveTextContent('992');
  });
});
