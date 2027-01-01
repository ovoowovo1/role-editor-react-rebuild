// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ProgressBar } from './ProgressBar';

afterEach(cleanup);

describe('ProgressBar', () => {
  it('clamps progress values to [0, 100] and handles non-finite inputs', () => {
    const { rerender } = render(<ProgressBar value={42.6} label="Loading" />);
    const bar = screen.getByRole('progressbar', { name: 'Loading' });
    expect(bar).toHaveAttribute('aria-valuenow', '43');

    rerender(<ProgressBar value={150} label="Loading" />);
    expect(bar).toHaveAttribute('aria-valuenow', '100');

    rerender(<ProgressBar value={Number.NaN} label="Loading" />);
    expect(bar).toHaveAttribute('aria-valuenow', '0');
  });
});
