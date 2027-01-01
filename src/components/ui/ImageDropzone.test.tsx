// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageDropzone } from './ImageDropzone';

afterEach(cleanup);

describe('ImageDropzone', () => {
  it('renders empty state and triggers onSelect on file input change or drop', () => {
    const onSelect = vi.fn();
    const { container } = render(<ImageDropzone actionLabel="Upload" emptyLabel="Drop image here" onSelect={onSelect} />);

    expect(screen.getByText('Drop image here')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeInTheDocument();

    const file = new File(['abc'], 'sample.png', { type: 'image/png' });
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });
    expect(onSelect).toHaveBeenCalledWith(file);
  });

  it('renders preview image when previewUrl is provided and blocks drops when disabled', () => {
    const onSelect = vi.fn();
    render(
      <ImageDropzone
        actionLabel="Upload"
        emptyLabel="Empty"
        previewUrl="data:image/png;base64,iVBORw0KGgo="
        previewAlt="Preview"
        disabled
        onSelect={onSelect}
      />
    );

    expect(screen.getByAltText('Preview')).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo=');
    fireEvent.drop(screen.getByRole('button', { name: 'Upload' }), { dataTransfer: { files: [] } });
    expect(onSelect).not.toHaveBeenCalled();
  });
});
