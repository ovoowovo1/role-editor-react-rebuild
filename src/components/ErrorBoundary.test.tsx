// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from './ErrorBoundary';

function Boom({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) throw new Error('boom-chunk-failed');
  return <div>Recovered OK</div>;
}

describe('ErrorBoundary', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('catches render errors, shows fallback UI, and recovers on retry', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onError = vi.fn();
    const onReset = vi.fn();
    let shouldThrow = true;

    const { rerender } = render(
      <ErrorBoundary scope="panel" onError={onError} onReset={onReset}>
        <Boom shouldThrow={shouldThrow} />
      </ErrorBoundary>
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(consoleSpy).toHaveBeenCalled();

    shouldThrow = false;
    rerender(
      <ErrorBoundary scope="panel" onError={onError} onReset={onReset}>
        <Boom shouldThrow={shouldThrow} />
      </ErrorBoundary>
    );
    fireEvent.click(screen.getByRole('button'));

    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Recovered OK')).toBeInTheDocument();
  });
});
