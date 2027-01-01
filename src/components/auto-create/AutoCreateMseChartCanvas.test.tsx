// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-chartjs-2', () => ({
  Line: ({ data }: { data: { labels?: string[]; datasets?: { data: number[] }[] } }) => (
    <div data-testid="mock-chart-line" data-count={data.labels?.length ?? 0}>
      {data.datasets?.[0]?.data.join(',')}
    </div>
  )
}));

import AutoCreateMseChartCanvas from './AutoCreateMseChartCanvas';

afterEach(cleanup);

describe('AutoCreateMseChartCanvas', () => {
  it('renders chart container and maps history points into line dataset', () => {
    render(
      <AutoCreateMseChartCanvas
        points={[
          { key: 'p1', stage: 'run', step: 10, label: '10', mse: 0.25 },
          { key: 'p2', stage: 'run', step: 20, label: '20', mse: 0.12 }
        ]}
      />
    );

    expect(screen.getByTestId('auto-create-mse-chart-canvas')).toBeInTheDocument();
    const line = screen.getByTestId('mock-chart-line');
    expect(line).toHaveAttribute('data-count', '2');
    expect(line).toHaveTextContent('0.25,0.12');
  });
});
