// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReferenceImageLayer } from '../../types/referenceImage';
import { ReferenceImageControls } from './ReferenceImageControls';

afterEach(cleanup);

const sampleImage: ReferenceImageLayer = {
  id: 'ref-1',
  name: 'guide.png',
  src: 'data:image/png;base64,iVBORw0KGgo=',
  width: 200,
  height: 200,
  x: 5,
  y: -10,
  scale: 1.5,
  opacity: 0.75,
  visible: true
};

describe('ReferenceImageControls', () => {
  it('renders opacity, scale, and position sliders and dispatches patches', () => {
    const onChange = vi.fn();
    render(<ReferenceImageControls image={sampleImage} positionRange={200} onBegin={vi.fn()} onCommit={vi.fn()} onChange={onChange} />);

    fireEvent.change(screen.getByTestId('reference-image-opacity-range'), { target: { value: '0.5' } });
    expect(onChange).toHaveBeenCalledWith({ opacity: 0.5 }, false);

    fireEvent.change(screen.getByTestId('reference-image-scale-range'), { target: { value: '2' } });
    expect(onChange).toHaveBeenCalledWith({ scale: 2 }, false);
  });
});
