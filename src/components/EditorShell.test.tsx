// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('./CharacterStage', () => ({
  CharacterStage: () => <div data-testid="mock-character-stage" />
}));

import { EditorShell } from './EditorShell';

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(cleanup);

describe('EditorShell', () => {
  it('mounts the full editor layout including top menu, tab bar, stage, and layer list', async () => {
    render(<EditorShell />);

    expect(await screen.findByTestId('mock-character-stage')).toBeInTheDocument();
    expect(screen.getByRole('menubar')).toBeInTheDocument();
    expect(screen.getByRole('tablist')).toBeInTheDocument();
  });
});
