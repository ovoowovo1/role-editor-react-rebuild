// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReferenceImagePanel } from './ReferenceImagePanel';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ReferenceImagePanel', () => {
  it('rejects unsupported file types and submits valid PNG files', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const onAddReferenceImage = vi.fn().mockResolvedValue(undefined);
    const { container } = render(<ReferenceImagePanel onAddReferenceImage={onAddReferenceImage} />);

    const addButton = screen.getByTestId('extra-add-reference-image-button');
    expect(addButton).toBeDisabled();

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const badFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [badFile] } });
    expect(addButton).toBeDisabled();
    expect(container.querySelector('.extra-message.error')).toBeInTheDocument();

    const pngFile = new File(['png'], 'sketch.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [pngFile] } });
    expect(screen.getByText('sketch.png')).toBeInTheDocument();
    expect(addButton).not.toBeDisabled();

    fireEvent.click(addButton);
    await waitFor(() => expect(onAddReferenceImage).toHaveBeenCalledWith(pngFile));
  });
});
