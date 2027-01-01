// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockShell = vi.fn(() => <div data-testid="mock-editor-shell">Shell Ready</div>);

vi.mock('./components/EditorShell', () => ({
  EditorShell: () => mockShell()
}));

import App from './App';

afterEach(() => {
  cleanup();
  mockShell.mockReset();
  mockShell.mockImplementation(() => <div data-testid="mock-editor-shell">Shell Ready</div>);
});

describe('App', () => {
  it('renders EditorShell inside root ErrorBoundary', () => {
    render(<App />);
    expect(screen.getByTestId('mock-editor-shell')).toHaveTextContent('Shell Ready');
  });

  it('catches root render errors with ErrorBoundary fallback', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockShell.mockImplementation(() => {
      throw new Error('Root boom');
    });

    render(<App />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    errorSpy.mockRestore();
  });
});
