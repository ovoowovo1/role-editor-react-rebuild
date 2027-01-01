// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

const renderMock = vi.fn();
const createRootMock = vi.fn(() => ({ render: renderMock }));

vi.mock('react-dom/client', () => ({
  default: { createRoot: createRootMock }
}));

vi.mock('./App', () => ({
  default: () => null
}));

vi.mock('./batchRender', () => ({}));

afterEach(() => {
  vi.resetModules();
  renderMock.mockClear();
  createRootMock.mockClear();
  document.body.innerHTML = '';
  window.history.replaceState({}, '', '/');
});

describe('main entry', () => {
  it('mounts App into #root on normal routes', async () => {
    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);

    await import('./main');

    expect(createRootMock).toHaveBeenCalledWith(root);
    expect(renderMock).toHaveBeenCalledTimes(1);
  });

  it('loads batchRender instead of mounting App on /batch-render', async () => {
    window.history.replaceState({}, '', '/batch-render');

    await import('./main');

    expect(createRootMock).not.toHaveBeenCalled();
  });
});
